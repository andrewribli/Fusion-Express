#!/usr/bin/env node
/**
 * Create/attach iOS 1.0.25 App Store version, set What's New, submit for App Review.
 * Pulls 1.0.24 out of WAITING_FOR_REVIEW if needed, renames to 1.0.25.
 * Usage: node scripts/asc-submit-025-graceries.mjs [buildNumber]
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

const APP_ID = "6819612841";
const TARGET_VERSION = "1.0.25";
const BUILD_NUMBER = String(process.argv[2] || "164");
const WHATS_NEW =
  "Renamed Groceries to Graceries and Canteens to GraceEats.";
const ASC = "https://api.appstoreconnect.apple.com";
const EXPO_GQL = "https://api.expo.dev/graphql";

function sessionSecret() {
  return JSON.parse(
    fs.readFileSync(path.join(os.homedir(), ".expo/state.json"), "utf8"),
  ).auth.sessionSecret;
}

async function expoGql(query, variables = {}) {
  const res = await fetch(EXPO_GQL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "expo-session": sessionSecret(),
    },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (json.errors?.length) throw new Error("Expo GQL: " + JSON.stringify(json.errors));
  return json.data;
}

async function fetchAscKey() {
  const list = await expoGql(
    `query($accountName: String!) {
      account {
        byName(accountName: $accountName) {
          appStoreConnectApiKeysPaginated(first: 20) {
            edges { node { id name keyIdentifier issuerIdentifier } }
          }
        }
      }
    }`,
    { accountName: "gracerun" },
  );
  const edges = list.account.byName.appStoreConnectApiKeysPaginated.edges || [];
  const preferred =
    edges.find((e) => e.node.keyIdentifier === "36BCXQGACP") || edges[0];
  const full = await expoGql(
    `query($id: ID!) {
      appStoreConnectApiKey {
        byId(id: $id) { id issuerIdentifier keyIdentifier keyP8 }
      }
    }`,
    { id: preferred.node.id },
  );
  const key = full.appStoreConnectApiKey.byId;
  if (!key?.keyP8) throw new Error("keyP8 missing");
  return {
    keyId: key.keyIdentifier,
    issuerId: key.issuerIdentifier,
    keyP8: key.keyP8,
  };
}

function makeJwt({ keyId, issuerId, keyP8 }) {
  const header = Buffer.from(
    JSON.stringify({ alg: "ES256", kid: keyId, typ: "JWT" }),
  ).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(
    JSON.stringify({
      iss: issuerId,
      iat: now,
      exp: now + 15 * 60,
      aud: "appstoreconnect-v1",
    }),
  ).toString("base64url");
  const data = `${header}.${payload}`;
  const sig = crypto.sign("sha256", Buffer.from(data), {
    key: crypto.createPrivateKey(keyP8),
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

async function sleep(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

async function cancelOpenReviewSubmissions(token) {
  const existing = await asc(
    token,
    "GET",
    `/v1/apps/${APP_ID}/reviewSubmissions?filter[platform]=IOS&limit=20`,
  );
  for (const s of existing.data || []) {
    const state = s.attributes.state;
    if (
      !["WAITING_FOR_REVIEW", "READY_FOR_REVIEW", "UNRESOLVED_ISSUES"].includes(
        state,
      )
    ) {
      continue;
    }
    console.log("Open reviewSubmission", s.id, state);
    try {
      await asc(token, "PATCH", `/v1/reviewSubmissions/${s.id}`, {
        data: {
          type: "reviewSubmissions",
          id: s.id,
          attributes: { canceled: true },
        },
      });
      console.log("Canceled reviewSubmission", s.id);
    } catch (e) {
      console.log(
        "Cancel reviewSubmission failed",
        s.id,
        e.status,
        JSON.stringify(e.body),
      );
    }
  }
}

async function cancelEmptyDraft(token) {
  const existing = await asc(
    token,
    "GET",
    `/v1/apps/${APP_ID}/reviewSubmissions?filter[platform]=IOS&limit=20`,
  );
  for (const s of existing.data || []) {
    const state = s.attributes.state;
    if (!["READY_FOR_REVIEW", "UNRESOLVED_ISSUES"].includes(state)) continue;
    const items = await asc(
      token,
      "GET",
      `/v1/reviewSubmissions/${s.id}/items?limit=20`,
    );
    const count = (items.data || []).length;
    console.log("Draft", s.id, state, "items=", count);
    if (count === 0) {
      try {
        await asc(token, "PATCH", `/v1/reviewSubmissions/${s.id}`, {
          data: {
            type: "reviewSubmissions",
            id: s.id,
            attributes: { canceled: true },
          },
        });
        console.log("Canceled empty draft", s.id);
      } catch (e) {
        console.log(
          "Cancel draft failed",
          s.id,
          e.status,
          JSON.stringify(e.body),
        );
      }
    }
  }
}

async function ensureVersion(token) {
  const versions = await asc(
    token,
    "GET",
    `/v1/apps/${APP_ID}/appStoreVersions?filter[platform]=IOS&limit=50`,
  );
  for (const v of versions.data || []) {
    console.log(
      " ",
      v.attributes.versionString,
      v.attributes.appVersionState || v.attributes.appStoreState,
      v.id,
    );
  }

  let version = (versions.data || []).find(
    (v) => v.attributes.versionString === TARGET_VERSION,
  );
  if (version) {
    console.log(
      "Using existing",
      version.attributes.versionString,
      version.attributes.appVersionState,
      version.id,
    );
    return version;
  }

  let editable = (versions.data || []).find((v) =>
    [
      "PREPARE_FOR_SUBMISSION",
      "DEVELOPER_REJECTED",
      "REJECTED",
      "METADATA_REJECTED",
      "INVALID_BINARY",
      "WAITING_FOR_REVIEW",
      "READY_FOR_REVIEW",
    ].includes(v.attributes.appVersionState),
  );

  if (editable) {
    if (
      ["WAITING_FOR_REVIEW", "IN_REVIEW"].includes(
        editable.attributes.appVersionState,
      )
    ) {
      try {
        const sub = await asc(
          token,
          "GET",
          `/v1/appStoreVersions/${editable.id}/appStoreVersionSubmission`,
        );
        if (sub.data?.id) {
          console.log("Removing classic submission", sub.data.id);
          await asc(
            token,
            "DELETE",
            `/v1/appStoreVersionSubmissions/${sub.data.id}`,
          );
        }
      } catch (e) {
        console.log("No classic submission / remove failed", e.status);
      }
      await cancelOpenReviewSubmissions(token);
      await sleep(3000);
      const refreshed = await asc(
        token,
        "GET",
        `/v1/appStoreVersions/${editable.id}`,
      );
      editable = refreshed.data;
      console.log(
        "After pull-from-review",
        editable.attributes.versionString,
        editable.attributes.appVersionState,
      );
    }

    if (editable.attributes.versionString !== TARGET_VERSION) {
      console.log(
        "Renaming",
        editable.attributes.versionString,
        "->",
        TARGET_VERSION,
      );
      version = (
        await asc(token, "PATCH", `/v1/appStoreVersions/${editable.id}`, {
          data: {
            type: "appStoreVersions",
            id: editable.id,
            attributes: {
              versionString: TARGET_VERSION,
              releaseType: "AFTER_APPROVAL",
            },
          },
        })
      ).data;
      return version;
    }
    return editable;
  }

  console.log("Creating appStoreVersion", TARGET_VERSION);
  version = (
    await asc(token, "POST", "/v1/appStoreVersions", {
      data: {
        type: "appStoreVersions",
        attributes: {
          platform: "IOS",
          versionString: TARGET_VERSION,
          releaseType: "AFTER_APPROVAL",
        },
        relationships: {
          app: { data: { type: "apps", id: APP_ID } },
        },
      },
    })
  ).data;
  console.log("Created version", version.id, version.attributes.appVersionState);
  return version;
}

async function waitForBuild(token) {
  for (let i = 0; i < 60; i++) {
    const builds = await asc(
      token,
      "GET",
      `/v1/builds?filter[app]=${APP_ID}&filter[version]=${BUILD_NUMBER}&limit=10&sort=-uploadedDate`,
    );
    const build = (builds.data || [])[0];
    if (build) {
      const state = build.attributes.processingState;
      const expired = build.attributes.expired;
      console.log(
        `Build ${BUILD_NUMBER} id=${build.id} state=${state} expired=${expired}`,
      );
      if (state === "VALID" && !expired) return build;
      if (state === "FAILED" || state === "INVALID") {
        throw new Error(`Build ${BUILD_NUMBER} processing ${state}`);
      }
    } else {
      console.log(`Build ${BUILD_NUMBER} not in ASC yet (try ${i + 1})`);
    }
    await sleep(15000);
  }
  throw new Error(`Timed out waiting for build ${BUILD_NUMBER}`);
}

async function setWhatsNew(token, versionId) {
  const locs = await asc(
    token,
    "GET",
    `/v1/appStoreVersions/${versionId}/appStoreVersionLocalizations`,
  );
  let en =
    (locs.data || []).find((l) => l.attributes.locale === "en-US") ||
    (locs.data || [])[0];
  if (!en) {
    en = (
      await asc(token, "POST", "/v1/appStoreVersionLocalizations", {
        data: {
          type: "appStoreVersionLocalizations",
          attributes: { locale: "en-US", whatsNew: WHATS_NEW },
          relationships: {
            appStoreVersion: {
              data: { type: "appStoreVersions", id: versionId },
            },
          },
        },
      })
    ).data;
  } else {
    await asc(token, "PATCH", `/v1/appStoreVersionLocalizations/${en.id}`, {
      data: {
        type: "appStoreVersionLocalizations",
        id: en.id,
        attributes: { whatsNew: WHATS_NEW },
      },
    });
  }
  console.log("Set en-US whatsNew (" + WHATS_NEW.length + " chars)");
}

async function submitViaReviewSubmissions(token, versionId) {
  await cancelEmptyDraft(token);

  let submission;
  try {
    submission = (
      await asc(token, "POST", "/v1/reviewSubmissions", {
        data: {
          type: "reviewSubmissions",
          attributes: { platform: "IOS" },
          relationships: {
            app: { data: { type: "apps", id: APP_ID } },
          },
        },
      })
    ).data;
  } catch (e) {
    // Reuse existing READY_FOR_REVIEW draft if create fails
    const existing = await asc(
      token,
      "GET",
      `/v1/apps/${APP_ID}/reviewSubmissions?filter[platform]=IOS&limit=10`,
    );
    submission = (existing.data || []).find((s) =>
      ["READY_FOR_REVIEW", "UNRESOLVED_ISSUES"].includes(s.attributes.state),
    );
    if (!submission) throw e;
    console.log("Reusing draft", submission.id, submission.attributes.state);
  }
  console.log("Created reviewSubmission", submission.id);

  try {
    await asc(token, "POST", "/v1/reviewSubmissionItems", {
      data: {
        type: "reviewSubmissionItems",
        relationships: {
          reviewSubmission: {
            data: { type: "reviewSubmissions", id: submission.id },
          },
          appStoreVersion: {
            data: { type: "appStoreVersions", id: versionId },
          },
        },
      },
    });
  } catch (e) {
    console.log("add item", e.status, JSON.stringify(e.body));
    // continue if already added
  }

  const submitted = await asc(
    token,
    "PATCH",
    `/v1/reviewSubmissions/${submission.id}`,
    {
      data: {
        type: "reviewSubmissions",
        id: submission.id,
        attributes: { submitted: true },
      },
    },
  );
  console.log("Submitted via reviewSubmissions");
  console.log(JSON.stringify(submitted.data?.attributes, null, 2));
  return submitted.data;
}

async function main() {
  console.log(`Target ${TARGET_VERSION} (${BUILD_NUMBER}) for app ${APP_ID}`);
  const token = makeJwt(await fetchAscKey());
  console.log("ASC key ready");

  const version = await ensureVersion(token);
  const build = await waitForBuild(token);

  console.log("Attaching build", build.attributes.version, build.id);
  await asc(token, "PATCH", `/v1/appStoreVersions/${version.id}`, {
    data: {
      type: "appStoreVersions",
      id: version.id,
      relationships: {
        build: { data: { type: "builds", id: build.id } },
      },
    },
  });
  console.log("Attached build", build.attributes.version, "id=" + build.id);

  await setWhatsNew(token, version.id);
  await submitViaReviewSubmissions(token, version.id);

  await sleep(3000);
  const after = (await asc(token, "GET", `/v1/appStoreVersions/${version.id}`))
    .data;
  const attached = await asc(
    token,
    "GET",
    `/v1/appStoreVersions/${version.id}/build`,
  );
  const result = {
    version: after.attributes.versionString,
    state: after.attributes.appVersionState,
    build: attached.data?.attributes?.version,
    buildId: attached.data?.id,
  };
  console.log(
    `FINAL version=${result.version} state=${result.state} build=${result.build} buildId=${result.buildId}`,
  );
  console.log(
    "ASC: https://appstoreconnect.apple.com/apps/6819612841/appstore/ios/version/inflight",
  );
  console.log("RESULT", JSON.stringify(result));
}

main().catch((e) => {
  console.error(e);
  if (e.body) console.error(JSON.stringify(e.body, null, 2));
  process.exit(1);
});
