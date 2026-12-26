// Cloudflare side of the remote installer (docs/specs/13-remote-installer.md), run inside the
// signaling tool container by scripts/install-remote.sh. Subcommands:
//   cloudflare   log in, prepare state, ensure the TURN key, deploy the Worker
//   invite       issue an admin-phone invite and print it as a QR code
//   logout       remove the stored Cloudflare login
//   uninstall    delete the Worker and the TURN key, then forget the secrets
import { spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import {
  parseTurnKey,
  prepareState,
  publicOrigin,
  readEnvFile,
  signalUrl,
  workersDevEnabled,
  writeEnvFile,
} from "./remote-lib.mjs";

const CONFIG = ".env";
const SECRETS = ".secrets.env";
const interactive = process.stdin.isTTY === true;

function say(text) {
  process.stdout.write(`${text}\n`);
}

// Runs cf without a shell; secrets never go on the command line.
function run(args, { env = {}, capture = false, inherit = false } = {}) {
  return new Promise((resolve) => {
    const child = spawn("npx", ["--no-install", ...args], {
      env: { ...process.env, ...env },
      stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"],
    });
    let out = "";
    if (!inherit) {
      child.stdout.on("data", (d) => {
        out += d;
        if (!capture) process.stdout.write(d);
      });
      child.stderr.on("data", (d) => {
        out += d;
        if (!capture) process.stderr.write(d);
      });
    }
    child.on("close", (code) => resolve({ code: code ?? 1, out }));
  });
}

async function ask(question) {
  if (!interactive) return null;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

function fail(message) {
  process.stderr.write(`\n[中止] ${message}\n`);
  process.exit(1);
}

function workerEnv(config) {
  return {
    TESROID_WORKER_NAME: config.TESROID_WORKER_NAME ?? "",
    TESROID_WORKER_DOMAIN: config.TESROID_WORKER_DOMAIN ?? "",
    TESROID_WORKERS_DEV: String(workersDevEnabled({ ...process.env, ...config })),
  };
}

// Spec: docs/specs/13-remote-installer.md#2.4
async function ensureLogin() {
  const who = await run(["cf", "auth", "whoami", "--json"], { capture: true });
  try {
    if (JSON.parse(who.out).authenticated === true) return;
  } catch {
    // not JSON: treat as logged out
  }
  say("\nCloudflare にログインします。表示された URL をスマホなどで開き、コードを入力して承認してください（5 分以内）。");
  const login = await run(["cf", "auth", "login", "--no-browser"], { inherit: true });
  if (login.code !== 0) fail("ログインできませんでした。もう一度実行してください。");
}

// Spec: docs/specs/13-remote-installer.md#2.5
async function ensureTurnKey(config, secrets) {
  if (secrets.TURN_KEY_ID) {
    const found = await run(["cf", "realtime", "turn", "keys", "get", secrets.TURN_KEY_ID], {
      capture: true,
    });
    if (found.code === 0) return secrets;
    say("保存済みの TURN キーが見つからないため、作り直します。");
  }
  const created = await run(
    ["cf", "realtime", "turn", "keys", "create", "--name", config.TESROID_WORKER_NAME],
    { capture: true },
  );
  if (created.code !== 0) {
    const reason = created.out.replace(/\s+/g, " ").slice(0, 400);
    fail(
      `TURN キーを作れませんでした。支払い方法の登録などを求められた場合は、ダッシュボードで内容を確認してから再実行してください。\n詳細: ${reason}`,
    );
  }
  const jsonStart = created.out.indexOf("{");
  const { uid, key } = parseTurnKey(created.out.slice(jsonStart));
  return { ...secrets, TURN_KEY_ID: uid, TURN_KEY_API_TOKEN: key };
}

async function cloudflare() {
  let config = readEnvFile(CONFIG);
  const secretsBefore = readEnvFile(SECRETS);
  let domain;
  if (config.TESROID_WORKER_DOMAIN === undefined) {
    // compose always passes the variable (empty when unset), so the terminal answer comes first.
    domain = interactive
      ? ((await ask(
          "\n車で開く URL のドメイン（<任意のサブドメイン>.<あなたのドメイン> の形。サブドメインは自由に決める。Cloudflare で管理しているゾーンに限る。空欄なら workers.dev）: ",
        )) ?? "")
      : (process.env.TESROID_WORKER_DOMAIN ?? "");
  }
  const prepared = prepareState(config, secretsBefore, { domain });
  config = prepared.config;
  writeEnvFile(CONFIG, config);
  writeEnvFile(SECRETS, prepared.secrets);
  say(`Worker 名: ${config.TESROID_WORKER_NAME}`);

  await ensureLogin();
  const secrets = await ensureTurnKey(config, prepared.secrets);
  writeEnvFile(SECRETS, secrets);

  say("\nWorker をデプロイします…");
  const deployed = await run(["npm", "run", "deploy", "--", "--secrets-file", SECRETS], {
    env: workerEnv(config),
  });
  if (deployed.code !== 0) {
    fail(
      "デプロイに失敗しました。ドメインを指定した場合は、そのゾーンが同じ Cloudflare アカウントにあるか確かめ、signaling/.env を直して再実行してください。",
    );
  }
  let origin;
  try {
    origin = publicOrigin(config.TESROID_WORKER_DOMAIN, deployed.out);
  } catch (e) {
    fail(e.message);
  }
  writeEnvFile(CONFIG, { TESROID_PUBLIC_ORIGIN: origin });
  say(`\n公開 URL: ${origin}`);
}

// Spec: docs/specs/13-remote-installer.md#2.8
async function invite() {
  const config = readEnvFile(CONFIG);
  const secrets = readEnvFile(SECRETS);
  const origin = config.TESROID_PUBLIC_ORIGIN;
  if (!origin || !secrets.PAIRING_TOKEN) fail("先に導入を完了してください。");
  let res;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    res = await fetch(`${origin}/pair/api/admin/invite`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secrets.PAIRING_TOKEN}` },
    }).catch(() => null);
    if (res?.status === 201) break;
    // A new custom domain can take a little while to answer.
    await new Promise((r) => setTimeout(r, 6000));
  }
  if (res?.status !== 201) fail(`招待を発行できませんでした（${res?.status ?? "接続できません"}）。`);
  const { invite: code } = await res.json();
  const url = `${origin}/pair/admin/#invite=${code}`;
  const qrcode = await import("qrcode");
  const qr = await qrcode.toString(url, { type: "terminal", small: true, errorCorrectionLevel: "L" });
  say("\n管理用スマホの登録: iPhone のカメラで次の QR コードを読み取り、Safari で開いてください（10 分有効・1 回だけ）。");
  say(qr);
  say(url);
  writeEnvFile(CONFIG, { TESROID_ADMIN_INVITED: "1" });
}

async function logout() {
  await run(["cf", "auth", "logout"], { capture: true });
  say("Cloudflare からログアウトしました。");
}

// Spec: docs/specs/13-remote-installer.md#2.10
async function uninstall() {
  const config = readEnvFile(CONFIG);
  const secrets = readEnvFile(SECRETS);
  const name = config.TESROID_WORKER_NAME;
  if (!name) fail("導入の記録（signaling/.env）がありません。");
  const typed = (await ask(`\n削除する Worker 名「${name}」を入力してください: `)) ?? process.env.TESROID_CONFIRM_WORKER;
  if (typed?.trim() !== name) fail("名前が一致しないため、何も削除していません。");
  await ensureLogin();
  const removed = await run(["cf", "workers", "delete", name, "--force"]);
  if (removed.code !== 0) say("Worker の削除に失敗しました（すでに削除済みかもしれません）。");
  if (secrets.TURN_KEY_ID) {
    const turn = await run(["cf", "realtime", "turn", "keys", "delete", secrets.TURN_KEY_ID, "--force"], {
      capture: true,
    });
    say(turn.code === 0 ? "TURN キーを削除しました。" : "TURN キーの削除に失敗しました（すでに削除済みかもしれません）。");
  }
  if (existsSync(SECRETS)) rmSync(SECRETS);
  writeEnvFile(CONFIG, { TESROID_PUBLIC_ORIGIN: "", TESROID_ADMIN_INVITED: "" });
  say("Cloudflare 側の後始末が終わりました。");
}

const commands = { cloudflare, invite, logout, uninstall };
const command = commands[process.argv[2] ?? ""];
if (!command) fail(`使い方: node scripts/remote-setup.mjs <${Object.keys(commands).join("|")}>`);
await command();
// Print the values the host script needs (non-secret) on a marked line.
if (process.argv[2] === "cloudflare") {
  const config = readEnvFile(CONFIG);
  say(`@@SIGNAL_URL=${signalUrl(config.TESROID_PUBLIC_ORIGIN)}`);
}
