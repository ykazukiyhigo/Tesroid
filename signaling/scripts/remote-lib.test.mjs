import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  parseTurnKey,
  prepareState,
  publicOrigin,
  readEnvFile,
  removeEnvKeys,
  signalUrl,
  upsertEnv,
  workersDevEnabled,
  writeEnvFile,
} from "./remote-lib.mjs";

describe("仕様 13 AC-01 状態は初回だけ作る", () => {
  it("1 回目で名前と 2 つのシークレットを作り、2 回目は同じ値で、権限は 0600", () => {
    const dir = mkdtempSync(join(tmpdir(), "remote-state-"));
    const configPath = join(dir, ".env");
    const secretsPath = join(dir, ".secrets.env");
    for (let round = 0; round < 2; round += 1) {
      const next = prepareState(readEnvFile(configPath), readEnvFile(secretsPath), { domain: "" });
      writeEnvFile(configPath, next.config);
      writeEnvFile(secretsPath, next.secrets);
    }
    const first = prepareState({}, {}, { domain: "" });
    const config = readEnvFile(configPath);
    const secrets = readEnvFile(secretsPath);
    const again = prepareState(config, secrets);
    assert.deepEqual(again.config, config);
    assert.deepEqual(again.secrets, secrets);
    assert.match(secrets.PAIRING_TOKEN, /^[A-Za-z0-9_-]{43}$/);
    assert.match(secrets.HOME_SECRET, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(secrets.PAIRING_TOKEN, first.secrets.PAIRING_TOKEN);
    assert.equal(statSync(secretsPath).mode & 0o777, 0o600);
    assert.equal(statSync(configPath).mode & 0o777, 0o600);
  });

  it("既存のドメインは、新しい入力で上書きしない", () => {
    const next = prepareState({ TESROID_WORKER_DOMAIN: "tv.example.com" }, {}, { domain: "other.example.com" });
    assert.equal(next.config.TESROID_WORKER_DOMAIN, "tv.example.com");
  });
});

describe("仕様 13 AC-02 Worker 名の生成と検証", () => {
  it("名前がなければ tesroid- と 8 文字の英小文字・数字になる", () => {
    assert.match(prepareState({}, {}).config.TESROID_WORKER_NAME, /^tesroid-[a-z0-9]{8}$/);
  });

  it("不正な名前はエラーになる", () => {
    assert.throws(() => prepareState({ TESROID_WORKER_NAME: "Bad_Name" }, {}), /Worker 名/);
    assert.throws(() => prepareState({ TESROID_WORKER_NAME: "-x" }, {}), /Worker 名/);
  });
});

describe("仕様 13 AC-03 直下の .env の更新", () => {
  it("指定したキーだけを置き換え・追加し、ほかの行と順序は変えない", () => {
    const before = "# comment\nCOMPOSE_PROFILES=vaapi\nSIGNAL_URL=old\nTUNNEL_TOKEN=\n";
    const after = upsertEnv(before, { SIGNAL_URL: "wss://tv.example.com/ws", TESROID_IMAGE: "img:1" });
    assert.equal(
      after,
      "# comment\nCOMPOSE_PROFILES=vaapi\nSIGNAL_URL=wss://tv.example.com/ws\nTUNNEL_TOKEN=\nTESROID_IMAGE=img:1\n",
    );
    assert.equal(removeEnvKeys(after, ["SIGNAL_URL", "TESROID_IMAGE"]), "# comment\nCOMPOSE_PROFILES=vaapi\nTUNNEL_TOKEN=\n");
  });

  it("ホスト側スクリプトの awk 版と同じ結果になる", async () => {
    const { execFileSync } = await import("node:child_process");
    const dir = mkdtempSync(join(tmpdir(), "remote-env-"));
    const envPath = join(dir, ".env");
    const before = "# comment\nCOMPOSE_PROFILES=vaapi\nSIGNAL_URL=old\nTUNNEL_TOKEN=\n";
    writeEnvFile(envPath, {});
    execFileSync("sh", ["-c", `printf '%s' "$BEFORE" > .env`], { cwd: dir, env: { BEFORE: before } });
    const script = readFileSync(new URL("../../scripts/install-remote.sh", import.meta.url), "utf8");
    const fn = /upsert_root_env\(\) \{[\s\S]*?\n\}\n/.exec(script)?.[0];
    assert.ok(fn, "upsert_root_env not found");
    execFileSync("bash", ["-c", `${fn}\nupsert_root_env SIGNAL_URL TESROID_IMAGE`], {
      cwd: dir,
      env: { ...process.env, UP_SIGNAL_URL: "wss://tv.example.com/ws", UP_TESROID_IMAGE: "img:1" },
    });
    assert.equal(
      readFileSync(envPath, "utf8"),
      upsertEnv(before, { SIGNAL_URL: "wss://tv.example.com/ws", TESROID_IMAGE: "img:1" }),
    );
    assert.equal(statSync(envPath).mode & 0o777, 0o600);
  });
});

describe("仕様 13 AC-04 公開 URL の決定", () => {
  it("ドメインがあればそれ、なければデプロイ結果の workers.dev、どちらもなければ案内つきエラー", () => {
    assert.equal(publicOrigin("tv.example.com", ""), "https://tv.example.com");
    const output = "│  Deployed demo triggers\n│    https://tesroid-ab12cd34.someone.workers.dev\n";
    assert.equal(publicOrigin("", output), "https://tesroid-ab12cd34.someone.workers.dev");
    assert.equal(signalUrl("https://tv.example.com"), "wss://tv.example.com/ws");
    assert.throws(() => publicOrigin("", "Deployed"), /workers\.dev のサブドメイン/);
  });
});

describe("仕様 13 AC-05 TURN キー作成の応答の読み取り", () => {
  it("result で包まれた応答と包まれていない応答の両方から uid と key を取り出す", () => {
    const bare = { uid: "abc", name: "x", secret: "s3cret", created: "t", modified: "t" };
    assert.deepEqual(parseTurnKey(JSON.stringify(bare)), { uid: "abc", key: "s3cret" });
    assert.deepEqual(parseTurnKey({ success: true, result: bare }), { uid: "abc", key: "s3cret" });
    assert.deepEqual(parseTurnKey({ uid: "abc", key: "old" }), { uid: "abc", key: "old" });
    assert.throws(() => parseTurnKey({ result: { uid: "abc" } }), /uid と secret/);
  });
});

describe("仕様 13 AC-06 workers.dev の切り替え", () => {
  it("ドメインありは偽、なしと TESROID_WORKERS_DEV=true は真", () => {
    assert.equal(workersDevEnabled({ TESROID_WORKER_DOMAIN: "tv.example.com" }), false);
    assert.equal(workersDevEnabled({ TESROID_WORKER_DOMAIN: "" }), true);
    assert.equal(
      workersDevEnabled({ TESROID_WORKER_DOMAIN: "tv.example.com", TESROID_WORKERS_DEV: "true" }),
      true,
    );
  });
});
