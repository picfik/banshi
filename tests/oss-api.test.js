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

test("adds protocol procurement mode to legacy OSS settings and allows custom steps", async (t) => {
  const context = await setup();
  t.after(() => context.close());
  const oldModeIds = ["direct-delegation", "inquiry-comparison", "open-tender", "reverse-auction"];
  context.objects.set("test/data/cases.json", new Blob([JSON.stringify({
    version: 1,
    cases: [],
    audit: [],
    settings: {
      procurementModes: oldModeIds.map((id) => ({
        id,
        title: id,
        steps: [{ id: `${id}-1`, title: "原有步骤", guidance: "保留旧配置" }],
      })),
      ai: { provider: "aliyun", apiKey: "", model: "qwen-plus" },
    },
  })], { type: "application/json" }));

  const config = await context.api("/api/config");
  assert.ok(config.handlingPaths.some((path) => path.id === "protocol-purchase" && path.title === "协议采购"));
  const protocolMode = config.procurementModes.find((mode) => mode.id === "protocol-purchase");
  assert.ok(protocolMode.steps.length > 0);

  const customized = config.procurementModes.map((mode) => mode.id === "protocol-purchase"
    ? { ...mode, steps: [{ title: "本单位协议流程", guidance: "按制度办理" }] }
    : mode);
  const saved = await context.api("/api/settings/procurement", {
    method: "PUT",
    body: JSON.stringify({ modes: customized }),
  });
  assert.equal(saved.modes.length, 5);
  assert.equal(saved.modes.find((mode) => mode.id === "protocol-purchase").steps[0].title, "本单位协议流程");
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

test("failed case deletion restores linked note associations", async (t) => {
  const context = await setup();
  t.after(() => context.close());

  const record = await context.createCase("笔记关联事项");
  const created = await context.api("/api/notes", {
    method: "POST",
    body: JSON.stringify({ title: "需要保留关联", content: "", caseId: record.id }),
  });
  context.setFailDataWrites(true);

  await assert.rejects(
    context.api(`/api/cases/${record.id}`, { method: "DELETE" }),
    (error) => error.code === "OSS_SYNC_FAILED",
  );

  context.setFailDataWrites(false);
  assert.equal((await context.api("/api/cases")).cases.some((item) => item.id === record.id), true);
  assert.equal((await context.api("/api/notes")).notes.find((note) => note.id === created.note.id).caseId, record.id);
});

test("online notes support validated create, update and delete with OSS persistence", async (t) => {
  const context = await setup();
  t.after(() => context.close());

  const initialNotes = (await context.api("/api/notes")).notes.filter((note) => !note.isDailyDocument);
  assert.deepEqual(initialNotes, []);
  await assert.rejects(
    context.api("/api/notes", {
      method: "POST",
      body: JSON.stringify({ title: " ", content: "" }),
    }),
    (error) => error.status === 400 && error.code === "INVALID_NOTE_TITLE",
  );
  await assert.rejects(
    context.api("/api/notes", {
      method: "POST",
      body: JSON.stringify({ title: "超长内容", content: "a".repeat(20001) }),
    }),
    (error) => error.status === 400 && error.code === "INVALID_NOTE_CONTENT",
  );
  await assert.rejects(
    context.api("/api/notes", {
      method: "POST",
      body: JSON.stringify({ title: "无效关联", caseId: "missing-case" }),
    }),
    (error) => error.status === 404 && error.code === "CASE_NOT_FOUND",
  );

  const linkedCase = await context.createCase("笔记关联事项");
  const created = await context.api("/api/notes", {
    method: "POST",
    body: JSON.stringify({ title: "  工作备忘  ", content: "第一行\n第二行", caseId: linkedCase.id }),
  });
  assert.equal(created.note.title, "工作备忘");
  assert.equal(created.note.content, "第一行\n第二行");
  assert.equal(created.note.caseId, linkedCase.id);
  assert.equal(created.sync.status, "success");

  const standalone = await context.api("/api/notes", {
    method: "POST",
    body: JSON.stringify({ title: "独立笔记", content: "无需关联事项" }),
  });
  assert.equal(standalone.note.caseId, null);

  const updated = await context.api(`/api/notes/${created.note.id}`, {
    method: "PATCH",
    body: JSON.stringify({ title: "更新后的备忘" }),
  });
  assert.equal(updated.note.title, "更新后的备忘");
  assert.equal(updated.note.caseId, linkedCase.id);
  assert.equal((await context.api("/api/notes")).notes.find((note) => note.id === created.note.id).content, "第一行\n第二行");

  await context.api(`/api/cases/${linkedCase.id}`, { method: "DELETE" });
  assert.equal((await context.api("/api/notes")).notes.find((note) => note.id === created.note.id).caseId, null);

  const removed = await context.api(`/api/notes/${created.note.id}`, { method: "DELETE" });
  assert.equal(removed.sync.status, "success");
  await context.api(`/api/notes/${standalone.note.id}`, { method: "DELETE" });
  const remainingNotes = (await context.api("/api/notes")).notes.filter((note) => !note.isDailyDocument);
  assert.deepEqual(remainingNotes, []);
});

test("failed note sync rolls back the in-memory note change", async (t) => {
  const context = await setup();
  t.after(() => context.close());
  const created = await context.api("/api/notes", {
    method: "POST",
    body: JSON.stringify({ title: "保留在云端", content: "内容" }),
  });

  context.setFailDataWrites(true);
  await assert.rejects(
    context.api(`/api/notes/${created.note.id}`, {
      method: "PATCH",
      body: JSON.stringify({ title: "未同步修改", content: "新内容" }),
    }),
    (error) => error.code === "OSS_SYNC_FAILED",
  );
  context.setFailDataWrites(false);
  const notes = await context.api("/api/notes");
  const retained = notes.notes.find((note) => note.id === created.note.id);
  assert.equal(retained.title, "保留在云端");
  assert.equal(retained.content, "内容");
});

test("daily lists are generated and legacy notes move to their creation date", async (t) => {
  const context = await setup();
  t.after(() => context.close());
  const created = new Date(2024, 0, 2, 12, 0, 0);
  const legacyDate = `${created.getFullYear()}-${String(created.getMonth() + 1).padStart(2, "0")}-${String(created.getDate()).padStart(2, "0")}`;
  context.objects.set("test/data/cases.json", new Blob([JSON.stringify({
    version: 1,
    cases: [],
    audit: [],
    todos: [],
    notes: [{
      id: "legacy-note", title: "旧笔记", content: "按创建日期归位", caseId: null,
      createdAt: created.toISOString(), updatedAt: created.toISOString(),
    }],
  })], { type: "application/json" }));

  const result = await context.api("/api/daily-lists");
  assert.ok(result.lists.some((list) => list.date === result.today));
  assert.ok(result.lists.some((list) => list.date === legacyDate));
  const notes = await context.api("/api/notes");
  const note = notes.notes.find((item) => item.id === "legacy-note");
  assert.equal(note.listDate, legacyDate);
  assert.equal(note.entryKind, "idea");
});

test("unfinished todos from earlier documents appear in today's document", async (t) => {
  const context = await setup();
  t.after(() => context.close());
  const dateKey = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  const todayKey = dateKey(new Date());
  const old = new Date(2024, 0, 1, 12, 0, 0);
  const oldKey = dateKey(old);
  const at = old.toISOString();
  context.objects.set("test/data/cases.json", new Blob([JSON.stringify({
    version: 1,
    cases: [],
    audit: [],
    notes: [{
      id: "doc-old", title: oldKey, content: "<p>完成报告</p>", caseId: null,
      createdAt: at, updatedAt: at, listDate: oldKey, entryKind: "daily", format: "html", isDailyDocument: true,
    }],
    todos: [{
      id: "todo-1", title: "完成报告", dueDate: oldKey, assignee: "经办人",
      isCompleted: false, completedAt: null, createdAt: at, updatedAt: at,
      listDate: oldKey, entryKind: "todo", originalDueDate: oldKey,
      sourceNoteId: "doc-old", sourceText: "完成报告",
    }],
  })], { type: "application/json" }));

  await context.api("/api/todos");
  const notes = await context.api("/api/notes");
  const todayDoc = notes.notes.find((note) => note.isDailyDocument && note.listDate === todayKey);
  assert.ok(todayDoc);
  assert.ok(todayDoc.content.includes('data-todo-id="todo-1"'));
  assert.ok(todayDoc.content.includes('data-todo-check="todo-1"'));
  assert.ok(todayDoc.content.includes("顺延自"));
  const todos = await context.api("/api/todos");
  const todo = todos.todos.find((item) => item.id === "todo-1");
  assert.equal(todo.listDate, todayKey);
  assert.equal(todo.sourceNoteId, todayDoc.id);
});

test("each page load syncs pending todos into today's document without duplicates", async (t) => {
  const context = await setup();
  t.after(() => context.close());
  const date = new Date();
  const todayKey = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  const at = date.toISOString();
  context.objects.set("test/data/cases.json", new Blob([JSON.stringify({
    version: 1,
    cases: [],
    audit: [],
    notes: [{
      id: "doc-today", title: todayKey, content: "<p><br></p>", caseId: null,
      createdAt: at, updatedAt: at, listDate: todayKey, entryKind: "daily", format: "html", isDailyDocument: true,
    }],
    todos: [{
      id: "todo-today", title: "同步待办", dueDate: todayKey, assignee: "经办人",
      isCompleted: false, completedAt: null, createdAt: at, updatedAt: at,
      listDate: todayKey, entryKind: "todo", originalDueDate: todayKey,
    }],
  })], { type: "application/json" }));

  await context.api("/api/todos");
  const first = await context.api("/api/notes");
  const doc = first.notes.find((note) => note.id === "doc-today");
  assert.ok(doc.content.includes('data-todo-id="todo-today"'));
  assert.ok(doc.content.includes('data-todo-check="todo-today"'));
  assert.ok(doc.content.indexOf("待办区域") < doc.content.indexOf('data-todo-id="todo-today"'));
  assert.ok(doc.content.indexOf('data-todo-id="todo-today"') < doc.content.indexOf("笔记区域"));
  assert.equal(doc.content.split('data-todo-id="todo-today"').length - 1, 1);
  assert.equal((await context.api("/api/todos")).todos[0].sourceNoteId, "doc-today");

  await context.api("/api/todos");
  const second = await context.api("/api/notes");
  const docAgain = second.notes.find((note) => note.id === "doc-today");
  assert.equal(docAgain.content.split('data-todo-id="todo-today"').length - 1, 1);
});

test("daily document migrates legacy mixed content into todo and note sections", async (t) => {
  const context = await setup();
  t.after(() => context.close());
  const date = new Date();
  const todayKey = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  const at = date.toISOString();
  context.objects.set("test/data/cases.json", new Blob([JSON.stringify({
    version: 1,
    cases: [],
    audit: [],
    notes: [{
      id: "legacy-doc", title: todayKey,
      content: '<p>随手记的想法</p><p><span class="todo-checkbox" data-todo-check="legacy-todo">☐</span><span class="todo-mark" data-todo-id="legacy-todo">迁移待办</span></p><p>继续记笔记</p>',
      caseId: null, createdAt: at, updatedAt: at, listDate: todayKey,
      entryKind: "daily", format: "html", isDailyDocument: true,
    }],
    todos: [{
      id: "legacy-todo", title: "迁移待办", dueDate: todayKey, assignee: "经办人",
      isCompleted: false, completedAt: null, createdAt: at, updatedAt: at,
      listDate: todayKey, entryKind: "todo", originalDueDate: todayKey,
      sourceNoteId: "legacy-doc", sourceText: "迁移待办",
    }],
  })], { type: "application/json" }));

  await context.api("/api/todos");
  const { notes } = await context.api("/api/notes");
  const doc = notes.find((note) => note.id === "legacy-doc");
  assert.ok(doc.content.indexOf("待办区域") < doc.content.indexOf('data-todo-id="legacy-todo"'));
  assert.ok(doc.content.indexOf('data-todo-id="legacy-todo"') < doc.content.indexOf("笔记区域"));
  assert.ok(doc.content.indexOf("随手记的想法") > doc.content.indexOf("笔记区域"));
  assert.ok(doc.content.indexOf("继续记笔记") > doc.content.indexOf("笔记区域"));
});

test("syncing a todo keeps its original note paragraph for back-to-note", async (t) => {
  const context = await setup();
  t.after(() => context.close());
  const date = new Date();
  const todayKey = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  const at = date.toISOString();
  context.objects.set("test/data/cases.json", new Blob([JSON.stringify({
    version: 1,
    cases: [],
    audit: [],
    notes: [{
      id: "source-doc", title: todayKey,
      content: '<p><strong>待办区域</strong></p><p><span class="todo-checkbox" data-todo-check="source-todo">☐</span><span class="todo-mark" data-todo-id="source-todo">原始笔记文字</span></p><p><strong>笔记区域</strong></p><p>原始笔记文字</p><p>其他笔记</p>',
      caseId: null, createdAt: at, updatedAt: at, listDate: todayKey,
      entryKind: "daily", format: "html", isDailyDocument: true,
    }],
    todos: [{
      id: "source-todo", title: "原始笔记文字", dueDate: todayKey, assignee: "经办人",
      isCompleted: false, completedAt: null, createdAt: at, updatedAt: at,
      listDate: todayKey, entryKind: "todo", originalDueDate: todayKey,
      sourceNoteId: "source-doc", sourceText: "原始笔记文字",
    }],
  })], { type: "application/json" }));

  await context.api("/api/todos");
  const { notes } = await context.api("/api/notes");
  const doc = notes.find((note) => note.id === "source-doc");
  assert.ok(doc.content.includes('data-todo-id="source-todo"'));
  assert.ok(doc.content.includes("<p>原始笔记文字</p>"), "original note paragraph must remain");
  assert.ok(doc.content.includes("其他笔记"));
});

test("all unfinished todos including future ones are pulled into today's document", async (t) => {
  const context = await setup();
  t.after(() => context.close());
  const dateKey = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  const todayKey = dateKey(new Date());
  const first = new Date(2099, 0, 2, 12, 0, 0);
  const second = new Date(2099, 0, 3, 12, 0, 0);
  const firstKey = dateKey(first);
  const secondKey = dateKey(second);
  const at = first.toISOString();
  context.objects.set("test/data/cases.json", new Blob([JSON.stringify({
    version: 1,
    cases: [],
    audit: [],
    notes: [{
      id: "doc-future", title: firstKey, content: "<p>完成报告</p>", caseId: null,
      createdAt: at, updatedAt: at, listDate: firstKey, entryKind: "daily", format: "html", isDailyDocument: true,
    }],
    todos: [{
      id: "todo-future", title: "完成报告", dueDate: firstKey, assignee: "经办人",
      isCompleted: false, completedAt: null, createdAt: at, updatedAt: at,
      listDate: firstKey, entryKind: "todo", originalDueDate: firstKey,
      sourceNoteId: "doc-future", sourceText: "完成报告",
    }],
  })], { type: "application/json" }));

  await context.api("/api/daily-lists/ensure", {
    method: "POST",
    body: JSON.stringify({ date: secondKey }),
  });
  const notes = await context.api("/api/notes");
  const nextDoc = notes.notes.find((note) => note.isDailyDocument && note.listDate === secondKey);
  assert.ok(nextDoc);
  assert.ok(!nextDoc.content.includes('data-todo-id="todo-future"'));
  const todayDoc = notes.notes.find((note) => note.isDailyDocument && note.listDate === todayKey);
  assert.ok(todayDoc.content.includes('data-todo-id="todo-future"'));
  const todos = await context.api("/api/todos");
  const todo = todos.todos.find((item) => item.id === "todo-future");
  assert.equal(todo.listDate, todayKey);
  assert.equal(todo.dueDate, todayKey);
  assert.equal(todo.sourceNoteId, todayDoc.id);
});

test("global search finds every daily list by date", async (t) => {
  const context = await setup();
  t.after(() => context.close());
  const created = new Date(2024, 0, 2, 12, 0, 0);
  const legacyDate = `${created.getFullYear()}-${String(created.getMonth() + 1).padStart(2, "0")}-${String(created.getDate()).padStart(2, "0")}`;
  context.objects.set("test/data/cases.json", new Blob([JSON.stringify({
    version: 1, cases: [], audit: [], todos: [], notes: [],
  })], { type: "application/json" }));
  const ensured = await context.api("/api/daily-lists/ensure", {
    method: "POST",
    body: JSON.stringify({ date: legacyDate }),
  });
  const now = new Date();
  const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  assert.equal(ensured.today, todayKey);
  const result = await context.api("/api/search?q=" + encodeURIComponent(legacyDate));
  assert.ok(result.results.some((item) => item.field === "清单日期" && item.dailyDate === legacyDate));
});

test("carrying unfinished todos to today is idempotent", async (t) => {
  const context = await setup();
  t.after(() => context.close());
  const created = new Date(2024, 0, 2, 12, 0, 0);
  context.objects.set("test/data/cases.json", new Blob([JSON.stringify({
    version: 1,
    cases: [],
    audit: [],
    notes: [],
    todos: [{
      id: "carry-todo", title: "未完成事项", dueDate: "2024-01-01", assignee: "经办人",
      isCompleted: false, completedAt: null,
      createdAt: created.toISOString(), updatedAt: created.toISOString(),
    }],
  })], { type: "application/json" }));

  const target = (() => {
    const date = new Date();
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  })();
  const before = (await context.api("/api/todos")).todos.find((item) => item.id === "carry-todo");
  assert.equal(before.listDate, target);
  assert.equal(before.dueDate, target);
  assert.equal(before.originalDueDate, "2024-01-01");

  const first = await context.api("/api/daily-lists/ensure", {
    method: "POST",
    body: JSON.stringify({ date: target }),
  });
  assert.equal(first.carried, 0);
  const second = await context.api("/api/daily-lists/ensure", {
    method: "POST",
    body: JSON.stringify({ date: target }),
  });
  assert.equal(second.carried, 0);
  const after = (await context.api("/api/todos")).todos.find((item) => item.id === "carry-todo");
  assert.equal(after.listDate, target);
});

test("completing a todo keeps its block in the daily document", async (t) => {
  const context = await setup();
  t.after(() => context.close());
  const { today } = await context.api("/api/daily-lists");
  const created = await context.api("/api/todos", {
    method: "POST",
    body: JSON.stringify({
      title: "笔记待办", dueDate: today, assignee: "林楚",
      sourceNoteId: "note-9", sourceText: "采集的笔记原文",
    }),
  });
  const todoId = created.todo.id;

  await context.api(`/api/todos/${todoId}`, {
    method: "PATCH",
    body: JSON.stringify({
      title: created.todo.title, dueDate: created.todo.dueDate, assignee: created.todo.assignee,
      isCompleted: true, repeat: "none",
    }),
  });

  const notes = await context.api("/api/notes");
  const daily = notes.notes.find((item) => item.isDailyDocument && item.listDate === today);
  assert.ok(daily.content.includes(`data-todo-id="${todoId}"`), "completed todo block should remain in document");
  assert.ok(daily.content.includes("采集的笔记原文"));
  assert.ok(daily.content.includes("☑"));
});

test("todos originating from a note get a back-to-note link, including existing ones", async (t) => {
  const context = await setup();
  t.after(() => context.close());
  const { today } = await context.api("/api/daily-lists");

  const created = await context.api("/api/todos", {
    method: "POST",
    body: JSON.stringify({
      title: "来自笔记的待办", dueDate: today, assignee: "林楚",
      sourceNoteId: "note-1", sourceText: "原笔记段落",
      originNoteId: "note-1", originText: "原笔记段落",
    }),
  });
  assert.equal(created.todo.originNoteId, "note-1");

  let notes = await context.api("/api/notes");
  let daily = notes.notes.find((item) => item.isDailyDocument && item.listDate === today);
  assert.ok(daily.content.includes('data-back-note="note-1"'));
  assert.ok(daily.content.includes("回到笔记"));

  const stripped = await context.api(`/api/notes/${daily.id}`, {
    method: "PATCH",
    body: JSON.stringify({
      content: daily.content.replace(/ <span class="todo-back-link"[\s\S]*?<\/span>/, ""),
      format: "html",
    }),
  });
  assert.ok(!stripped.note.content.includes('data-back-note="note-1"'));

  await context.api("/api/daily-lists/ensure", {
    method: "POST",
    body: JSON.stringify({ date: today, carryOver: false }),
  });
  notes = await context.api("/api/notes");
  daily = notes.notes.find((item) => item.isDailyDocument && item.listDate === today);
  assert.ok(daily.content.includes('data-back-note="note-1"'), "existing todo should regain back link");
});

test("note-origin todo keeps its created date after carry-over for back-to-note", async (t) => {
  const context = await setup();
  t.after(() => context.close());
  const sourceDate = "2024-03-06";
  const today = (await context.api("/api/daily-lists")).today;

  const created = await context.api("/api/todos", {
    method: "POST",
    body: JSON.stringify({
      title: "旧笔记待办", dueDate: sourceDate, listDate: sourceDate, assignee: "林楚",
      originNoteId: "note-old", originText: "旧笔记原文",
    }),
  });
  assert.equal(created.todo.createdAt.slice(0, 10), sourceDate, "created date should be the source note date");

  await context.api("/api/daily-lists/ensure", {
    method: "POST",
    body: JSON.stringify({ date: today }),
  });
  const after = (await context.api("/api/todos")).todos.find((item) => item.id === created.todo.id);
  assert.equal(after.listDate, today, "todo should be carried to today");
  assert.equal(after.createdAt.slice(0, 10), sourceDate, "created date must stay on source date after carry-over");
});

test("sync keeps source note text so back-to-note can locate it", async (t) => {
  const context = await setup();
  t.after(() => context.close());
  const { today } = await context.api("/api/daily-lists");

  const created = await context.api("/api/todos", {
    method: "POST",
    body: JSON.stringify({
      title: "从笔记加的待办", dueDate: today, assignee: "林楚",
      sourceText: "珍贵的笔记原文", originNoteId: "note-1", originText: "珍贵的笔记原文",
    }),
  });
  assert.ok(created.todo.id);

  await context.api(`/api/todos/${created.todo.id}`, {
    method: "PATCH",
    body: JSON.stringify({
      title: created.todo.title, dueDate: created.todo.dueDate, assignee: created.todo.assignee,
      isCompleted: true, repeat: "none",
    }),
  });

  const notes = await context.api("/api/notes");
  const daily = notes.notes.find((item) => item.isDailyDocument && item.listDate === today);
  assert.ok(daily.content.includes("珍贵的笔记原文"), "source note text must remain for back-to-note");
  assert.ok(daily.content.includes(`data-todo-id="${created.todo.id}"`), "todo block must remain");
  assert.ok(daily.content.includes("data-back-note"));
});

test("only todos with a source note get a back link", async (t) => {
  const context = await setup();
  t.after(() => context.close());
  const { today } = await context.api("/api/daily-lists");

  const fromNote = await context.api("/api/todos", {
    method: "POST",
    body: JSON.stringify({
      title: "来自笔记", dueDate: today, assignee: "林楚",
      sourceText: "原文一", originNoteId: "note-1", originText: "原文一",
    }),
  });
  const plain = await context.api("/api/todos", {
    method: "POST",
    body: JSON.stringify({ title: "普通待办", dueDate: today, assignee: "林楚" }),
  });

  const blockFor = (content, id) => {
    const markerIndex = content.indexOf(`data-todo-id="${id}"`);
    assert.ok(markerIndex >= 0, `todo ${id} should be in document`);
    return content.slice(
      content.lastIndexOf("<p", markerIndex),
      content.indexOf("</p>", markerIndex) + 4,
    );
  };

  let notes = await context.api("/api/notes");
  let daily = notes.notes.find((item) => item.isDailyDocument && item.listDate === today);
  assert.ok(blockFor(daily.content, fromNote.todo.id).includes("data-back-note="), "note todo should have a back link");
  assert.ok(!blockFor(daily.content, plain.todo.id).includes("data-back-note="), "plain todo must not have a back link");

  await context.api(`/api/todos/${fromNote.todo.id}`, {
    method: "PATCH",
    body: JSON.stringify({
      title: "来自笔记", dueDate: today, assignee: "林楚",
      isCompleted: true, repeat: "none", originNoteId: null, originText: null,
    }),
  });
  notes = await context.api("/api/notes");
  daily = notes.notes.find((item) => item.isDailyDocument && item.listDate === today);
  assert.ok(!blockFor(daily.content, fromNote.todo.id).includes("data-back-note="), "removed source link should be cleaned up");
});

test("past daily documents can be created and edited without carrying todos", async (t) => {
  const context = await setup();
  t.after(() => context.close());
  const pastDate = "2024-03-05";
  context.objects.set("test/data/cases.json", new Blob([JSON.stringify({
    version: 1,
    cases: [],
    audit: [],
    notes: [],
    todos: [],
  })], { type: "application/json" }));

  const ensured = await context.api("/api/daily-lists/ensure", {
    method: "POST",
    body: JSON.stringify({ date: pastDate, carryOver: false }),
  });
  assert.equal(ensured.carried, 0);
  assert.equal(ensured.date, pastDate);
  assert.ok(ensured.lists.some((list) => list.date === pastDate));

  const notes = await context.api("/api/notes");
  const daily = notes.notes.find((item) => item.isDailyDocument && item.listDate === pastDate);
  assert.ok(daily);
  assert.ok(daily.content.includes("待办区域"));

  const updated = await context.api(`/api/notes/${daily.id}`, {
    method: "PATCH",
    body: JSON.stringify({ content: `${daily.content}<p>补记的历史内容</p>`, format: "html" }),
  });
  assert.ok(updated.note.content.includes("补记的历史内容"));
  assert.equal(updated.note.listDate, pastDate);
});

test("new notes and todos are bound to today's daily list", async (t) => {
  const context = await setup();
  t.after(() => context.close());
  const { today } = await context.api("/api/daily-lists");
  const note = await context.api("/api/notes", {
    method: "POST",
    body: JSON.stringify({ title: "今日想法", content: "记录一条想法" }),
  });
  assert.equal(note.note.listDate, today);
  assert.equal(note.note.entryKind, "idea");
  const todo = await context.api("/api/todos", {
    method: "POST",
    body: JSON.stringify({ title: "今日提醒", dueDate: today, assignee: "经办人", entryKind: "reminder" }),
  });
  assert.equal(todo.todo.listDate, today);
  assert.equal(todo.todo.entryKind, "reminder");
  const result = await context.api("/api/daily-lists");
  assert.ok(result.lists.some((list) => list.date === today));
  const notes = await context.api("/api/notes");
  const daily = notes.notes.find((item) => item.isDailyDocument && item.listDate === today);
  assert.ok(daily);
  assert.ok(daily.content.includes("今日提醒"));
  assert.ok(daily.content.indexOf("待办区域") < daily.content.indexOf("今日提醒"));
  assert.ok(daily.content.indexOf("今日提醒") < daily.content.indexOf("笔记区域"));
});

test("rich text notes and todos are searchable as plain text", async (t) => {
  const context = await setup();
  t.after(() => context.close());
  await context.api("/api/notes", {
    method: "POST",
    body: JSON.stringify({ title: "采购备忘", content: "<p>预算里有一台<strong>咖啡机</strong></p>", format: "html" }),
  });
  await context.api("/api/todos", {
    method: "POST",
    body: JSON.stringify({
      title: "取材料", dueDate: "2026-12-16", assignee: "经办人", entryKind: "reminder",
    }),
  });
  const noteResults = await context.api("/api/search?q=" + encodeURIComponent("咖啡机"));
  assert.ok(noteResults.results.some((item) => item.field === "笔记内容" && item.noteId));
  const todoResults = await context.api("/api/search?q=" + encodeURIComponent("取材料"));
  assert.ok(todoResults.results.some((item) => item.field === "待办内容"));
});

test("global search covers all AI chat history messages", async (t) => {
  const context = await setup();
  t.after(() => context.close());
  const messages = Array.from({ length: 120 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    content: index === 0
      ? "早期历史检索标记-预算核对"
      : index === 119
        ? "最新历史检索标记-归档确认"
        : `普通聊天记录 ${index}`,
  }));
  await context.api("/api/ai/chat", {
    method: "POST",
    body: JSON.stringify({ messages }),
  });

  const oldResult = await context.api("/api/search?q=" + encodeURIComponent("早期历史检索标记"));
  assert.ok(oldResult.results.some((item) =>
    item.chatMessageIndex === 0 && item.chatRole === "user" && item.field === "聊天记录 · 用户提问",
  ));
  const latestResult = await context.api("/api/search?q=" + encodeURIComponent("最新历史检索标记"));
  assert.ok(latestResult.results.some((item) =>
    item.chatMessageIndex === 119 && item.chatRole === "assistant" && item.field === "聊天记录 · 助手回答",
  ));
});

test("completing a repeating todo creates the next occurrence", async (t) => {
  const context = await setup();
  t.after(() => context.close());
  const created = await context.api("/api/todos", {
    method: "POST",
    body: JSON.stringify({
      title: "周例会", dueDate: "2026-12-16", assignee: "经办人", repeat: "weekly",
    }),
  });
  assert.equal(created.todo.repeat, "weekly");
  const result = await context.api(`/api/todos/${created.todo.id}`, {
    method: "PATCH",
    body: JSON.stringify({
      title: "周例会", dueDate: "2026-12-16", assignee: "经办人", isCompleted: true,
      repeat: "weekly",
    }),
  });
  assert.ok(result.nextTodo);
  assert.equal(result.nextTodo.dueDate, "2026-12-23");
  assert.equal(result.nextTodo.listDate, "2026-12-23");
  assert.equal(result.nextTodo.isCompleted, false);
  assert.equal(result.nextTodo.originalDueDate, "2026-12-16");
  const todos = await context.api("/api/todos");
  assert.equal(todos.todos.length, 2);
});

test("AI chat history keeps all messages through the OSS data store", async (t) => {
  const context = await setup();
  t.after(() => context.close());
  const messages = Array.from({ length: 120 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    content: `历史消息 ${index + 1}`,
  }));
  const saved = await context.api("/api/ai/chat", {
    method: "POST",
    body: JSON.stringify({ messages }),
  });
  assert.equal(saved.messages.length, 120);
  const loaded = await context.api("/api/ai/chat");
  assert.deepEqual(loaded.messages, messages);
  await context.api("/api/ai/chat", { method: "DELETE" });
  const cleared = await context.api("/api/ai/chat");
  assert.equal(cleared.messages.length, 0);
});

test("todos accept slash-formatted due dates", async (t) => {
  const context = await setup();
  t.after(() => context.close());
  const result = await context.api("/api/todos", {
    method: "POST",
    body: JSON.stringify({ title: "归一化日期", dueDate: "2026/12/16", assignee: "经办人" }),
  });
  assert.equal(result.todo.dueDate, "2026-12-16");
  assert.match(result.todo.listDate, /^\d{4}-\d{2}-\d{2}$/);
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

test("OSS API imports and deletes more than 500 cases", async (t) => {
  const context = await setup();
  t.after(() => context.close());

  const first = await context.api("/api/cases", {
    method: "POST",
    body: JSON.stringify({ title: "同名事项", source: "已有来源" }),
  });
  assert.ok(first.case.id);

  await assert.rejects(
    context.api("/api/cases", {
      method: "POST",
      body: JSON.stringify({ title: "同名事项", source: "新增来源" }),
    }),
    (error) => error.status === 409 && error.code === "DUPLICATE_CASE_TITLE",
  );
  const confirmed = await context.api("/api/cases", {
    method: "POST",
    body: JSON.stringify({
      title: "同名事项",
      source: "新增来源",
      allowDuplicateTitles: ["同名事项"],
    }),
  });
  assert.ok(confirmed.case.id);

  const imported = await context.api("/api/cases/bulk", {
    method: "POST",
    body: JSON.stringify({
      cases: Array.from({ length: 501 }, (_, index) => ({
        title: `批量事项${index + 1}`,
        source: "批量导入来源",
      })),
    }),
  });
  assert.equal(imported.cases.length, 501);
  const linkedNote = await context.api("/api/notes", {
    method: "POST",
    body: JSON.stringify({ title: "批量删除关联", content: "", caseId: imported.cases[0].id }),
  });
  const deleted = await context.api("/api/cases/bulk", {
    method: "DELETE",
    body: JSON.stringify({ caseIds: imported.cases.map((record) => record.id) }),
  });
  assert.equal(deleted.deletedCount, 501);
  assert.equal((await context.api("/api/cases")).cases.length, 2);
  assert.equal((await context.api("/api/notes")).notes.find((note) => note.id === linkedNote.note.id).caseId, null);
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

test("file library deduplicates content with case attachments, supports CRUD and global search", async (t) => {
  const context = await setup();
  t.after(() => context.close());

  const record = await context.createCase("文件库关联事项");
  const attachment = await context.upload(record, "case-asset.txt");
  const makeLibraryForm = (filename, content, description) => {
    const form = new FormData();
    form.set("file", new File([content], filename, { type: "text/plain" }));
    form.set("description", description);
    return form;
  };

  const added = await context.api("/api/library", {
    method: "POST",
    body: makeLibraryForm("library-copy.txt", "same file", "library-description-token"),
  });
  assert.equal(added.reused, false);
  assert.equal(added.file.objectKey, attachment.attachment.objectKey);
  assert.equal((await context.api("/api/library")).files.length, 1);

  const repeated = await context.api("/api/library", {
    method: "POST",
    body: makeLibraryForm("another-name.txt", "same file", "ignored description"),
  });
  assert.equal(repeated.reused, true);
  assert.equal((await context.api("/api/library")).files.length, 1);
  assert.ok((await context.api("/api/search?q=same%20file")).results.some((item) =>
    item.libraryFileId === added.file.id && item.field === "文件库内容",
  ));

  const removedCase = await context.api(`/api/cases/${record.id}`, { method: "DELETE" });
  assert.equal(removedCase.preservedAttachmentCount, 1);
  assert.equal(context.deleted.length, 0);
  const remainingCase = await context.createCase("文件库保留事项");
  const remainingAttachment = await context.upload(remainingCase, "case-asset.txt");
  assert.equal(remainingAttachment.attachment.objectKey, added.file.objectKey);

  const sameSizeDifferentContent = await context.api("/api/library", {
    method: "POST",
    body: makeLibraryForm("library-copy.txt", "same fyle", "different-content-token"),
  });
  assert.notEqual(sameSizeDifferentContent.file.objectKey, added.file.objectKey);
  assert.equal((await context.api("/api/search?q=library-description-token")).results[0].libraryFileId, added.file.id);

  const edited = await context.api(`/api/library/${added.file.id}`, {
    method: "PATCH",
    body: JSON.stringify({ filename: "renamed-library.txt", description: "edited-library-token" }),
  });
  assert.equal(edited.file.filename, "renamed-library.txt");
  assert.equal((await context.api("/api/search?q=edited-library-token")).results[0].libraryFileId, added.file.id);

  const removed = await context.api(`/api/library/${added.file.id}`, { method: "DELETE" });
  assert.equal(removed.preservedSharedContent, true);
  assert.equal(context.deleted.length, 0);

  await context.api(`/api/cases/${remainingCase.id}/steps/source-register/attachments/${remainingAttachment.attachment.id}`, {
    method: "DELETE",
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(context.deleted.length, 1);

  await context.api(`/api/library/${sameSizeDifferentContent.file.id}`, { method: "DELETE" });
  assert.equal(context.deleted.length, 2);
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
  await context.getAttachmentUrl("attachments/image.png", { filename: "renamed file.png" });
  assert.deepEqual(globalThis.__lastSignedOssObject, {
    key: "attachments/image.png",
    options: { filename: "renamed file.png" },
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
