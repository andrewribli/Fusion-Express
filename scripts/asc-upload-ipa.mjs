#!/usr/bin/env node
/**
 * Upload an IPA to App Store Connect via the Build Upload API (no EAS Submit / Transporter).
 * Usage: node scripts/asc-upload-ipa.mjs <path-to.ipa> [version] [buildNumber]
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

const APP_ID = "6819612841";
const ASC = "https://api.appstoreconnect.apple.com";
const EXPO = "https://api.expo.dev/graphql";

const IPA_PATH = process.argv[2];
const VERSION = process.argv[3] || "1.0.25";
const BUILD_NUMBER = process.argv[4] || "164";

if (!IPA_PATH || !fs.existsSync(IPA_PATH)) {
  console.error("Usage: node scripts/asc-upload-ipa.mjs <ipa> [version] [build]");
  process.exit(1);
}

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
      exp: now + 15 * 60,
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

async function asc(token, method, urlPath, body) {
  const res = await fetch(`${ASC}${urlPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    const err = new Error(`ASC ${method} ${urlPath} -> ${res.status}`);
    err.body = json;
    err.status = res.status;
    throw err;
  }
  return json;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const fileStat = fs.statSync(IPA_PATH);
  const fileName = path.basename(IPA_PATH);
  console.log(
    `Uploading ${IPA_PATH} (${fileStat.size} bytes) as ${VERSION} (${BUILD_NUMBER})`,
  );

  const key = await fetchAscKey();
  let token = makeJwt(key);
  console.log("ASC key ready");

  const upload = (
    await asc(token, "POST", "/v1/buildUploads", {
      data: {
        type: "buildUploads",
        attributes: {
          cfBundleShortVersionString: VERSION,
          cfBundleVersion: BUILD_NUMBER,
          platform: "IOS",
        },
        relationships: {
          app: { data: { type: "apps", id: APP_ID } },
        },
      },
    })
  ).data;
  console.log("buildUpload", upload.id, upload.attributes?.state);

  let fileRes;
  try {
    fileRes = await asc(token, "POST", "/v1/buildUploadFiles", {
      data: {
        type: "buildUploadFiles",
        attributes: {
          fileName,
          fileSize: fileStat.size,
          assetType: "ASSET",
          uti: "com.apple.ipa",
        },
        relationships: {
          buildUpload: { data: { type: "buildUploads", id: upload.id } },
        },
      },
    });
  } catch (e) {
    console.log("ASSET+uti failed, retrying BUILD", e.status, JSON.stringify(e.body));
    fileRes = await asc(token, "POST", "/v1/buildUploadFiles", {
      data: {
        type: "buildUploadFiles",
        attributes: {
          fileName,
          fileSize: fileStat.size,
          assetType: "BUILD",
        },
        relationships: {
          buildUpload: { data: { type: "buildUploads", id: upload.id } },
        },
      },
    });
  }

  const file = fileRes.data;
  const ops = file.attributes?.uploadOperations || [];
  console.log("buildUploadFile", file.id, "ops=", ops.length);

  const fd = fs.openSync(IPA_PATH, "r");
  try {
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      const offset = Number(op.offset || 0);
      const length = Number(op.length || fileStat.size);
      const buf = Buffer.alloc(length);
      fs.readSync(fd, buf, 0, length, offset);
      const headers = { Accept: "application/json" };
      for (const h of op.requestHeaders || []) {
        headers[h.name] = h.value;
      }
      console.log(
        `chunk ${i + 1}/${ops.length} offset=${offset} length=${length} method=${op.method}`,
      );
      const putRes = await fetch(op.url, {
        method: op.method || "PUT",
        headers,
        body: buf,
      });
      if (!putRes.ok) {
        const t = await putRes.text();
        throw new Error(`Chunk upload failed ${putRes.status}: ${t.slice(0, 500)}`);
      }
      console.log(`chunk ${i + 1} ok`);
    }
  } finally {
    fs.closeSync(fd);
  }

  // Refresh JWT in case upload took a while
  token = makeJwt(key);
  const committed = await asc(
    token,
    "PATCH",
    `/v1/buildUploadFiles/${file.id}`,
    {
      data: {
        type: "buildUploadFiles",
        id: file.id,
        attributes: { uploaded: true },
      },
    },
  );
  console.log(
    "committed",
    committed.data?.attributes?.state || committed.data?.attributes,
  );

  for (let i = 0; i < 40; i++) {
    token = makeJwt(key);
    const status = await asc(token, "GET", `/v1/buildUploads/${upload.id}`);
    const stateObj = status.data?.attributes?.state;
    const state =
      typeof stateObj === "string" ? stateObj : stateObj?.state;
    console.log(
      `buildUpload state=${state} (poll ${i + 1})`,
      JSON.stringify(stateObj),
    );
    if (
      ["COMPLETE", "COMPLETED", "PROCESSING_COMPLETE", "FAILED"].includes(
        state,
      )
    ) {
      console.log(JSON.stringify(status.data?.attributes, null, 2));
      break;
    }
    await sleep(15000);
  }

  // Confirm build appears
  for (let i = 0; i < 40; i++) {
    token = makeJwt(key);
    const builds = await asc(
      token,
      "GET",
      `/v1/builds?filter[app]=${APP_ID}&filter[version]=${BUILD_NUMBER}&limit=5&sort=-uploadedDate`,
    );
    const build = (builds.data || [])[0];
    if (build) {
      console.log(
        "ASC build",
        build.id,
        build.attributes.version,
        build.attributes.processingState,
      );
      if (build.attributes.processingState === "VALID") {
        console.log("RESULT", JSON.stringify({
          buildId: build.id,
          version: VERSION,
          build: BUILD_NUMBER,
          state: build.attributes.processingState,
        }));
        return;
      }
      if (
        build.attributes.processingState === "FAILED" ||
        build.attributes.processingState === "INVALID"
      ) {
        throw new Error(`Build processing ${build.attributes.processingState}`);
      }
    } else {
      console.log(`Build ${BUILD_NUMBER} not visible yet (try ${i + 1})`);
    }
    await sleep(15000);
  }
  throw new Error("Timed out waiting for ASC build processing");
}

main().catch((e) => {
  console.error(e);
  if (e.body) console.error(JSON.stringify(e.body, null, 2));
  process.exit(1);
});
