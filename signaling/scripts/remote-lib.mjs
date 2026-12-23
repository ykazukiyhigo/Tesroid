// Pure helpers for the remote installer (docs/specs/13-remote-installer.md). No I/O beyond the
// file helpers at the bottom, so the rules can be tested without Cloudflare.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";

export const DNS_LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
export const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const ALPHANUM = "abcdefghijklmnopqrstuvwxyz0123456789";

// Spec: docs/specs/13-remote-installer.md#2.2
export function randomSecret() {
  return randomBytes(32).toString("base64url");
}

// Spec: docs/specs/13-remote-installer.md#2.3
export function generateWorkerName(random = randomBytes) {
  const bytes = random(8);
  let suffix = "";
  for (const b of bytes) suffix += ALPHANUM[b % ALPHANUM.length];
  return `tesroid-${suffix}`;
}

// Parses KEY=VALUE lines; comments and blank lines are kept so a rewrite preserves them.
export function parseEnv(text) {
  const values = new Map();
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (match?.[1] !== undefined) values.set(match[1], match[2] ?? "");
  }
  return values;
}

// Spec: docs/specs/13-remote-installer.md#2.2 — replaces or appends only the given keys.
export function upsertEnv(text, updates) {
  const pending = new Map(Object.entries(updates));
  const lines = text === "" ? [] : text.replace(/\n$/, "").split(/\r?\n/);
  const out = lines.map((line) => {
    const key = /^\s*([A-Za-z_][A-Za-z0-9_]*)=/.exec(line)?.[1];
    if (key === undefined || !pending.has(key)) return line;
    const value = pending.get(key);
    pending.delete(key);
    return `${key}=${value}`;
  });
  for (const [key, value] of pending) out.push(`${key}=${value}`);
  return `${out.join("\n")}\n`;
}

// Spec: docs/specs/13-remote-installer.md#2.10 — removes the given keys and nothing else.
export function removeEnvKeys(text, keys) {
  const drop = new Set(keys);
  const kept = text
    .replace(/\n$/, "")
    .split(/\r?\n/)
    .filter((line) => !drop.has(/^\s*([A-Za-z_][A-Za-z0-9_]*)=/.exec(line)?.[1] ?? ""));
  return kept.length === 0 || (kept.length === 1 && kept[0] === "") ? "" : `${kept.join("\n")}\n`;
}

// Spec: docs/specs/13-remote-installer.md#2.2 / #2.3 — fills only what is missing.
export function prepareState(config, secrets, { domain, random = randomBytes } = {}) {
  const nextConfig = { ...config };
  const nextSecrets = { ...secrets };
  const name = nextConfig.TESROID_WORKER_NAME?.trim() || generateWorkerName(random);
  if (!DNS_LABEL.test(name)) {
    throw new Error(
      `Worker 名「${name}」は使えません。英小文字・数字・ハイフンの 1〜63 文字にしてください（signaling/.env）。`,
    );
  }
  nextConfig.TESROID_WORKER_NAME = name;
  if (nextConfig.TESROID_WORKER_DOMAIN === undefined && domain !== undefined) {
    nextConfig.TESROID_WORKER_DOMAIN = domain.trim().toLowerCase();
  }
  const chosen = nextConfig.TESROID_WORKER_DOMAIN ?? "";
  if (chosen !== "" && !HOSTNAME.test(chosen)) {
    throw new Error(`ドメイン「${chosen}」はホスト名として正しくありません（signaling/.env）。`);
  }
  for (const key of ["PAIRING_TOKEN", "HOME_SECRET"]) {
    if (!nextSecrets[key]) nextSecrets[key] = randomSecret();
  }
  return { config: nextConfig, secrets: nextSecrets };
}

// Spec: docs/specs/13-remote-installer.md#2.3
export function workersDevEnabled(env) {
  if (env.TESROID_WORKERS_DEV?.trim().toLowerCase() === "true") return true;
  return !env.TESROID_WORKER_DOMAIN?.trim();
}

// Spec: docs/specs/13-remote-installer.md#2.3 / #2.6
export function publicOrigin(domain, deployOutput) {
  if (domain) return `https://${domain}`;
  const found = /https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev\b/.exec(deployOutput ?? "")?.[0];
  if (!found) {
    throw new Error(
      "workers.dev の URL がデプロイ結果にありません。Cloudflare ダッシュボードで Workers & Pages を一度開いて workers.dev のサブドメインを作るか、signaling/.env にドメインを設定してから再実行してください。",
    );
  }
  return found;
}

export function signalUrl(origin) {
  return `${origin.replace(/^https:/, "wss:")}/ws`;
}

// Spec: docs/specs/13-remote-installer.md#2.5 — accepts the API envelope or the bare result.
export function parseTurnKey(json) {
  const value = typeof json === "string" ? JSON.parse(json) : json;
  const result = value?.result ?? value;
  const uid = result?.uid;
  // The API calls the key "secret" (2026-12); older documents call it "key".
  const key = result?.secret ?? result?.key;
  if (typeof uid !== "string" || uid === "" || typeof key !== "string" || key === "") {
    throw new Error("TURN キーの作成結果に uid と secret がありません。");
  }
  return { uid, key };
}

export function isValidPin(pin) {
  return /^\d{4,8}$/.test(pin);
}

// --- file helpers -------------------------------------------------------------------------

export function readEnvFile(path) {
  return existsSync(path) ? Object.fromEntries(parseEnv(readFileSync(path, "utf8"))) : {};
}

export function writePrivate(path, text) {
  writeFileSync(path, text, { mode: 0o600 });
  chmodSync(path, 0o600);
}

export function writeEnvFile(path, values) {
  const current = existsSync(path) ? readFileSync(path, "utf8") : "";
  writePrivate(path, upsertEnv(current, values));
}
