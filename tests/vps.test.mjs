import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { openStorage } from "../vps/storage.mjs";
import { createService } from "../vps/server.mjs";
import { reconcilePendingWork } from "../src/review/reconcile.ts";
import { pollForMissedPullRequestUpdates } from "../src/review/github-poll.ts";

const project = "Anasabubakar/glance";
test("VPS migrations isolate the configured owner and persist cache across restarts", async t => {
  const dir = mkdtempSync(tmpdir() + "/mergekeeper-");
  t.after(() => rmSync(dir, { recursive: true }));
  const file = dir + "/db";
  assert.throws(() => openStorage(file, 42, "other/repo"));
  const store = openStorage(file, 42, project);
  const { DB, KV } = store;
  assert.equal((await DB.prepare("SELECT COUNT(*) n FROM github_installations").first()).n, 0);
  assert.equal((await DB.prepare("SELECT telegram_user_id FROM maintainers").first()).telegram_user_id, 42);
  await DB.prepare("INSERT INTO github_installations (maintainer_id,github_installation_id,github_account_login) VALUES (1,2,'Anasabubakar')").run();
  for (const [id, name] of [[3,"glance"], [4,"unselected"]]) {
    await DB.prepare("INSERT INTO repos (maintainer_id,github_installation_id,github_repository_id,owner,name,full_name) VALUES (1,2,?,'Anasabubakar',?,?)")
      .bind(id,name,"Anasabubakar/"+name).run();
  }
  await DB.prepare("UPDATE repos SET active=1,merge_permission=1,dependency_bot_auto=1").run();
  const rows = await DB.prepare("SELECT active,merge_permission,dependency_bot_auto,review_strictness FROM repos ORDER BY id").all();
  assert.deepEqual(rows.results.map(Object.values), [[1,0,0,"strict"], [0,0,0,"strict"]]);
  await assert.rejects(DB.batch([DB.prepare("DELETE FROM vps_projects"), DB.prepare("INSERT INTO vps_projects VALUES(NULL),(NULL),('x'),('x')")]));
  assert.equal((await DB.prepare("SELECT COUNT(*) n FROM vps_projects").first()).n,1);
  await KV.put("delivery","ok",{expirationTtl:60});
  await KV.put("expired","ok",{expirationTtl:-1});
  assert.equal(await KV.get("expired"),null);
  store.close();
  assert.throws(() => openStorage(file, 43, project),/Unexpected maintainer/);
  const next = openStorage(file,42,project);
  assert.equal(await next.KV.get("delivery"),"ok");
  next.close();
});

test("real HTTP listener handles health, rejects unsigned hooks and accepts signed GitHub pings", async t => {
  const store = openStorage(":memory:",42,project);
  await reconcilePendingWork(store);
  await pollForMissedPullRequestUpdates(store);
  const config = { PUBLIC_ORIGIN:"https://example.test", GITHUB_WEBHOOK_SECRET:"fixture", TELEGRAM_MAINTAINER_ID:"42", TELEGRAM_WEBHOOK_SECRET:"private" };
  const service = createService(config,store);
  t.after(() => service.stop());
  service.server.listen(0,"127.0.0.1");
  await once(service.server,"listening");
  const base = "http://127.0.0.1:" + service.server.address().port;
  assert.equal((await fetch(base+"/health")).status,200);
  const post = (path, body, headers={}) => fetch(base+path,{method:"POST",body,headers});
  const headers = {"x-github-event":"ping","x-github-delivery":"delivery-123","content-type":"application/json"};
  assert.equal((await post("/webhooks/github","{}",headers)).status,401);
  headers["x-hub-signature-256"]="sha256="+createHmac("sha256","fixture").update("{}").digest("hex");
  assert.equal((await post("/webhooks/github","{}",headers)).status,202);
  assert.equal((await post("/webhooks/telegram",JSON.stringify({message:{from:{id:42},chat:{type:"private"}}}))).status,401);
  assert.equal((await post("/webhooks/github",JSON.stringify({repository:{full_name:"Anasabubakar/other"}}))).status,204);
});
