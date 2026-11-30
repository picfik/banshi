import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

async function setup() {
  const objects = new Map();
  const deleted = [];
  let failDataWrites = false;
  const ossClient = {
    async get(key) {
      if (!objects.has(key)) throw Object.assign(new Error("not found"), { code: "NoSuchKey" });
      return { content: objects.get(key) };
    },
    async put(key, value) {
      if (failDataWrites && key === "test/data/cases.json") throw new Error("simulated write failure");
      objects.set(key, value);
    },
    async delete(key) {
      deleted.push(key);
      objects.delete(key);
    },
  };
  globalThis.__testOssClient = ossClient;
  globalThis.window = {
    location: { origin: "https://example.test" },
    dispatchEvent() {},
  };
  globalThis.localStorage = {
    getItem() { return null; },
    setItem() {},
  };
  const vite = await createServer({
    configFile: false,
    root: fileURLToPath(new URL("../", import.meta.url)),
    resolve: {
      alias: [{
        find: "./oss",
        replacement: fileURLToPath(new URL("./fixtures/oss-client.js", import.meta.url)),
      }],
    },
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent",
  });
  try {
    const { api, getAttachmentUrl } = await vite.ssrLoadModule("/src/oss-api.ts");
    return {
      api,
      getAttachmentUrl,
      deleted,
      objects,
      setFailDataWrites(value) { failDataWrites = value; },
      async createCase(title) {
        return api("/api/cases", {
          method: "POST",
          body: JSON.stringify({ title, source: "测试来源" }),
        }).then((result) => result.case);
      },
      async upload(record, filename = "shared.txt", contentType = "text/plain") {
        const form = new FormData();
        form.set("file", new File(["same file"], filename, { type: contentType }));
        return api(`/api/cases/${record.id}/steps/source-register/attachments`, {
          method: "POST",
          body: form,
        });
      },
      async close() {
        await vite.close();
        delete globalThis.__testOssClient;
        delete globalThis.__lastSignedOssObject;
      },
    };
  } catch (error) {
    await vite.close();
    delete globalThis.__testOssClient;
    throw error;
  }
}

test("reuses matching attachments and preserves shared OSS objects", async (t) => {
  const context = await setup();
  t.after(() => context.close());

  const firstCase = await context.createCase("第一事项");
  const firstUpload = await context.upload(firstCase);
  const secondCase = await context.createCase("第二事项");
  const secondUpload = await context.upload(secondCase);

  assert.equal(firstUpload.attachment.objectKey, secondUpload.attachment.objectKey);
  assert.match(secondUpload.attachment.syncMessage, /未重复上传/);
  assert.equal([...context.objects.keys()].filter((key) => key.startsWith("test/attachments/")).length, 1);

  await assert.rejects(
    context.api(`/api/cases/${firstCase.id}/steps/source-register/attachments/${firstUpload.attachment.id}`, {
      method: "DELETE",
      body: JSON.stringify({ confirm: true }),
    }),
    (error) => error.status === 409 && error.code === "ATTACHMENT_SHARED",
  );

  const removedCase = await context.api(`/api/cases/${firstCase.id}`, { method: "DELETE" });
  assert.equal(removedCase.preservedAttachmentCount, 1);
  assert.equal(context.deleted.length, 0);

  await context.api(`/api/cases/${secondCase.id}/steps/source-register/attachments/${secondUpload.attachment.id}`, {
    method: "DELETE",
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(context.deleted.length, 1);
});

test("does not delete attachments when case deletion fails to sync", async (t) => {
  const context = await setup();
  t.after(() => context.close());

  const record = await context.createCase("保留事项");
  await context.upload(record, "unique.txt");
  context.setFailDataWrites(true);

  await assert.rejects(
    context.api(`/api/cases/${record.id}`, { method: "DELETE" }),
    (error) => error.code === "OSS_SYNC_FAILED",
  );

  const result = await context.api("/api/cases");
  assert.equal(result.cases.some((item) => item.id === record.id), true);
  assert.equal(context.deleted.length, 0);
});

test("bulk imports cases and safely deletes selected records", async (t) => {
  const context = await setup();
  t.after(() => context.close());

  await assert.rejects(
    context.api("/api/cases/bulk", {
      method: "POST",
      body: JSON.stringify({ cases: [{ title: "有效", source: "来源" }, { title: "", source: "来源" }] }),
    }),
    (error) => error.status === 400 && error.code === "INVALID_TITLE",
  );
  assert.equal((await context.api("/api/cases")).cases.length, 0);

  const imported = await context.api("/api/cases/bulk", {
    method: "POST",
    body: JSON.stringify({
      cases: [
        { title: "批量事项甲", source: "项目甲；起草人：甲" },
        { title: "批量事项乙", source: "项目乙；起草人：乙" },
        { title: "批量事项丙", source: "项目丙；起草人：丙" },
      ],
    }),
  });
  assert.equal(imported.cases.length, 3);
  const [first, second, last] = imported.cases;
  const uploadA = await context.upload(first, "shared-bulk.txt");
  const uploadB = await context.upload(second, "shared-bulk.txt");
  const uploadC = await context.upload(last, "shared-bulk.txt");
  assert.equal(uploadA.attachment.objectKey, uploadB.attachment.objectKey);
  assert.equal(uploadB.attachment.objectKey, uploadC.attachment.objectKey);

  const deleted = await context.api("/api/cases/bulk", {
    method: "DELETE",
    body: JSON.stringify({ caseIds: [first.id, second.id] }),
  });
  assert.equal(deleted.deletedCount, 2);
  assert.equal(deleted.preservedAttachmentCount, 1);
  assert.equal(context.deleted.length, 0);
  assert.deepEqual((await context.api("/api/cases")).cases.map((record) => record.id), [last.id]);

  const removedLast = await context.api(`/api/cases/${last.id}`, { method: "DELETE" });
  assert.equal(removedLast.deletedAttachmentCount, 1);
  assert.equal(context.deleted.length, 1);
});

test("renames cases and sorts important cases first and held cases last", async (t) => {
  const context = await setup();
  t.after(() => context.close());

  const ordinary = await context.createCase("普通事项");
  const important = await context.createCase("待办事项");
  const held = await context.createCase("暂缓事项");

  await assert.rejects(
    context.api(`/api/cases/${ordinary.id}/flags`, {
      method: "PATCH",
      body: JSON.stringify({ isImportant: true, isOnHold: true }),
    }),
    (error) => error.status === 400 && error.code === "INVALID_CASE_FLAGS",
  );

  const renamed = await context.api(`/api/cases/${ordinary.id}`, {
    method: "PATCH",
    body: JSON.stringify({ title: "  已修改名称  " }),
  });
  assert.equal(renamed.case.title, "已修改名称");

  await context.api(`/api/cases/${important.id}/flags`, {
    method: "PATCH",
    body: JSON.stringify({ isImportant: true, isOnHold: false }),
  });
  await context.api(`/api/cases/${held.id}/flags`, {
    method: "PATCH",
    body: JSON.stringify({ isImportant: false, isOnHold: true }),
  });

  const result = await context.api("/api/cases");
  assert.deepEqual(result.cases.map((record) => record.id), [important.id, ordinary.id, held.id]);
  assert.equal(result.cases[2].isOnHold, true);
});

test("accepts Office, image and archive attachments and rejects unsupported extensions", async (t) => {
  const context = await setup();
  t.after(() => context.close());
  const config = await context.api("/api/config");
  assert.equal(config.fileLimitBytes, 100 * 1024 * 1024);
  const record = await context.createCase("格式测试事项");

  const office = await context.upload(
    record,
    "采购文件.docx",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  );
  const archive = await context.upload(record, "材料.7z", "application/x-7z-compressed");
  const raster = await context.upload(record, "照片.heic", "image/heic");
  const vector = await context.upload(record, "图纸.svg", "image/svg+xml");
  const cameraRaw = await context.upload(record, "相机.cr3", "application/octet-stream");

  assert.equal(office.attachment.filename, "采购文件.docx");
  assert.equal(archive.attachment.filename, "材料.7z");
  assert.equal(raster.attachment.filename, "照片.heic");
  assert.equal(vector.attachment.filename, "图纸.svg");
  assert.equal(cameraRaw.attachment.filename, "相机.cr3");
  await assert.rejects(
    context.upload(record, "program.exe", "application/octet-stream"),
    (error) => error.status === 400 && error.code === "UNSUPPORTED_FILE_TYPE",
  );
});

test("creates signed inline URLs for browser preview without changing download URLs", async (t) => {
  const context = await setup();
  t.after(() => context.close());

  const previewUrl = await context.getAttachmentUrl("attachments/image.png", {
    inline: true,
  });
  assert.equal(previewUrl, "https://example.test/attachments/image.png");
  assert.deepEqual(globalThis.__lastSignedOssObject, {
    key: "attachments/image.png",
    options: { inline: true },
  });

  await context.getAttachmentUrl("attachments/image.png");
  assert.deepEqual(globalThis.__lastSignedOssObject, {
    key: "attachments/image.png",
    options: {},
  });
});

test("saves AI provider credentials and model in shared OSS settings", async (t) => {
  const context = await setup();
  t.after(() => context.close());

  const saved = await context.api("/api/settings/ai", {
    method: "PUT",
    body: JSON.stringify({ provider: "tencent", apiKey: "test-key", model: "hunyuan-test" }),
  });
  const config = await context.api("/api/config");
  const persisted = JSON.parse(await context.objects.get("test/data/cases.json").text());

  assert.equal(saved.aiEnabled, true);
  assert.deepEqual(config.aiPreferences, {
    provider: "tencent",
    apiKey: "test-key",
    model: "hunyuan-test",
  });
  assert.deepEqual(persisted.settings.ai, config.aiPreferences);
});

test("saves and reloads a case-wide AI analysis", async (t) => {
  const context = await setup();
  t.after(() => context.close());
  const record = await context.createCase("综合解读测试");
  const analysis = {
    summary: "根据附件整理的测试摘要",
    keyFacts: ["事实"],
    checks: ["待核对"],
    nextSteps: ["后续步骤"],
    cautions: ["注意事项"],
    humanVerification: ["人工核实"],
    disclaimer: "仅供辅助整理",
    generatedAt: "2026-01-02T03:04:05.000Z",
  };

  const saved = await context.api(`/api/cases/${record.id}/analysis`, {
    method: "PUT",
    body: JSON.stringify({ analysis }),
  });
  const loaded = await context.api(`/api/cases/${record.id}`);
  const persisted = JSON.parse(await context.objects.get("test/data/cases.json").text());

  assert.deepEqual(saved.case.aiAnalysis, analysis);
  assert.deepEqual(loaded.case.aiAnalysis, analysis);
  assert.deepEqual(persisted.cases.find((item) => item.id === record.id).aiAnalysis, analysis);
});
