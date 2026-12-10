#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const secret = JSON.parse(
  fs.readFileSync(path.join(os.homedir(), ".expo/state.json"), "utf8"),
).auth.sessionSecret;

const ids = process.argv.slice(2);
const query = `query($submissionId: ID!) {
  submissions {
    byId(submissionId: $submissionId) {
      id
      status
      createdAt
      updatedAt
      logFiles
    }
  }
}`;

for (const id of ids) {
  const res = await fetch("https://api.expo.dev/graphql", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "expo-session": secret,
    },
    body: JSON.stringify({ query, variables: { submissionId: id } }),
  });
  const json = await res.json();
  console.log(id, JSON.stringify(json, null, 2));
}
