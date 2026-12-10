#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

const ASC = "https://api.appstoreconnect.apple.com";
const EXPO = "https://api.expo.dev/graphql";
const BUILD_ID = process.argv[2] || "21a59462-c7ca-4c47-bc48-2ad2b8e7340e";

function sessionSecret() {
  return JSON.parse(
    fs.readFileSync(path.join(os.homedir(), ".expo/state.json"), "utf8"),
  ).auth.sessionSecret;
}

async function gql(query, variables = {}) {
  const res = await fetch(EXPO, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "expo-session": sessionSecret(),
    },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (json.errors?.length) throw new Error(JSON.stringify(json.errors));
  return json.data;
}

async function fetchAscKey() {
  const list = await gql(
    `query($accountName: String!) {
      account {
        byName(accountName: $accountName) {
          appStoreConnectApiKeysPaginated(first: 20) {
            edges { node { id keyIdentifier } }
          }
        }
      }
    }`,
    { accountName: "gracerun" },
  );
  const id = list.account.byName.appStoreConnectApiKeysPaginated.edges.find(
    (e) => e.node.keyIdentifier === "36BCXQGACP",
  ).node.id;
  const full = await gql(
    `query($id: ID!) {
      appStoreConnectApiKey {
        byId(id: $id) { issuerIdentifier keyIdentifier keyP8 }
      }
    }`,
    { id },
  );
  return full.appStoreConnectApiKey.byId;
}

function makeJwt(key) {
  const header = Buffer.from(
    JSON.stringify({ alg: "ES256", kid: key.keyIdentifier, typ: "JWT" }),
  ).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(
    JSON.stringify({
      iss: key.issuerIdentifier,
      iat: now,
      exp: now + 900,
      aud: "appstoreconnect-v1",
    }),
  ).toString("base64url");
  const data = `${header}.${payload}`;
  const sig = crypto.sign("sha256", Buffer.from(data), {
    key: crypto.createPrivateKey(key.keyP8),
    dsaEncoding: "ieee-p1363",
  });
  return `${data}.${sig.toString("base64url")}`;
}

async function asc(token, method, urlPath) {
  const res = await fetch(`${ASC}${urlPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
  });
  return res.json();
}

const token = makeJwt(await fetchAscKey());
const build = await asc(token, "GET", `/v1/builds/${BUILD_ID}`);
console.log(
  "build",
  JSON.stringify(
    {
      type: build.data?.type,
      id: build.data?.id,
      attrs: build.data?.attributes,
      errors: build.errors,
    },
    null,
    2,
  ),
);
const upload = await asc(token, "GET", `/v1/buildUploads/${BUILD_ID}`);
console.log(
  "upload",
  JSON.stringify(
    {
      type: upload.data?.type,
      id: upload.data?.id,
      state: upload.data?.attributes?.state,
      errors: upload.errors,
    },
    null,
    2,
  ),
);

// Also list recent builds without filter
const builds = await asc(
  token,
  "GET",
  `/v1/builds?filter[app]=6819612841&limit=5&sort=-uploadedDate`,
);
console.log(
  "recent",
  JSON.stringify(
    (builds.data || []).map((b) => ({
      id: b.id,
      version: b.attributes.version,
      state: b.attributes.processingState,
      uploaded: b.attributes.uploadedDate,
    })),
    null,
    2,
  ),
);
