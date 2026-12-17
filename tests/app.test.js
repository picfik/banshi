import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";
import vm from "node:vm";
import { createApp } from "../server/index.js";
import { createDataStore } from "../server/store.js";

const credentials = {
  AUTH_USERNAME: "test-operator",
  AUTH_PASSWORD: "test-password",
  SESSION_SECRET: "test-session-secret-with-more-than-32-characters",
  OSS_PREFIX: "test-prefix",
  AI_ENABLED: "false",
};

async function setup(options = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "casework-test-"));
  const dataStore = createDataStore(path.join(directory, "cases.json"));
  await dataStore.load();
  const app = await createApp({
    dataStore,
    uploadDir: path.join(directory, "uploads"),
    env: { ...credentials, ...options.env },
    ossClientPromise: options.ossClientPromise ?? null,
    aiService: options.aiService,
  });
  const agent = request.agent(app);
  const login = await agent.post("/api/auth/login").send({
    username: credentials.AUTH_USERNAME,
    password: credentials.AUTH_PASSWORD,
  });
  assert.equal(login.status, 200);
  return { agent, app, dataStore, directory };
}

async function newCase(agent) {
  const response = await agent.post("/api/cases").send({
    title: "测试事项",
    source: "工作交办",
    description: "虚构的测试记录",
    allowDuplicateTitles: ["测试事项"],
  });
  assert.equal(response.status, 201);
  return response.body.case;
}

test("backend blocks a step until its predecessor is completed", async (t) => {
  const context = await setup();
  t.after(() => rm(context.directory, { recursive: true, force: true }));
  const record = await newCase(context.agent);
  const blocked = await context.agent
    .post(`/api/cases/${record.id}/steps/source-verify/complete`)
    .send({});
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error.code, "STEP_NOT_CURRENT");
});

test("business APIs require an authenticated session", async (t) => {
  const context = await setup();
  t.after(() => rm(context.directory, { recursive: true, force: true }));
  const response = await request(context.app).get("/api/cases");
  assert.equal(response.status, 401);
  assert.equal(response.body.error.code, "UNAUTHENTICATED");
});

test("migrates existing procurement settings with the protocol purchase mode", async (t) => {
  const context = await setup();
  t.after(() => rm(context.directory, { recursive: true, force: true }));

  context.dataStore.data.settings.procurementModes = context.dataStore.data.settings.procurementModes
    .filter((mode) => mode.id !== "protocol-purchase");
  await context.dataStore.save();

  const migratedStore = createDataStore(path.join(context.directory, "cases.json"));
  await migratedStore.load();
  const modes = migratedStore.data.settings.procurementModes;
  assert.equal(modes.length, 5);
  assert.ok(modes.some((mode) => mode.id === "protocol-purchase" && mode.steps.length > 0));
  const persisted = JSON.parse(await readFile(path.join(context.directory, "cases.json"), "utf8"));
  assert.equal(persisted.settings.procurementModes.length, 5);
});

test("temporary todos support create, update, delete and validation", async (t) => {
  const context = await setup();
  t.after(() => rm(context.directory, { recursive: true, force: true }));

  const invalid = await context.agent.post("/api/todos").send({
    title: "",
    dueDate: "not-a-date",
    assignee: "",
  });
  assert.equal(invalid.status, 400);

  const created = await context.agent.post("/api/todos").send({
    title: "提交季度材料",
    dueDate: "2026-12-01",
    assignee: "张三",
  });
  assert.equal(created.status, 201);
  const todoId = created.body.todo.id;
  assert.equal(created.body.todo.isCompleted, false);
  assert.equal(created.body.todo.completedAt, null);

  const updated = await context.agent.patch(`/api/todos/${todoId}`).send({
    title: "提交季度材料并归档",
    dueDate: "2026-12-03",
    assignee: "李四",
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.todo.assignee, "李四");

  const completed = await context.agent.patch(`/api/todos/${todoId}`).send({
    title: "提交季度材料并归档",
    dueDate: "2026-12-03",
    assignee: "李四",
    isCompleted: true,
  });
  assert.equal(completed.status, 200);
  assert.equal(completed.body.todo.isCompleted, true);
  assert.ok(completed.body.todo.completedAt);

  const listed = await context.agent.get("/api/todos");
  assert.equal(listed.body.todos.length, 1);
  assert.equal(listed.body.todos[0].title, "提交季度材料并归档");

  const removed = await context.agent.delete(`/api/todos/${todoId}`);
  assert.equal(removed.status, 204);
  assert.equal((await context.agent.get("/api/todos")).body.todos.length, 0);
});

test("renames cases and orders important cases first and held cases last", async (t) => {
  const context = await setup();
  t.after(() => rm(context.directory, { recursive: true, force: true }));

  const ordinary = await newCase(context.agent);
  const important = await newCase(context.agent);
  const held = await newCase(context.agent);

  const renamed = await context.agent.patch(`/api/cases/${ordinary.id}`).send({ title: "  已修改名称  " });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.case.title, "已修改名称");

  const invalidTitle = await context.agent.patch(`/api/cases/${ordinary.id}`).send({ title: " " });
  assert.equal(invalidTitle.status, 400);
  assert.equal(invalidTitle.body.error.code, "INVALID_TITLE");

  assert.equal((await context.agent.patch(`/api/cases/${important.id}/flags`).send({
    isImportant: true,
    isOnHold: false,
  })).status, 200);
  assert.equal((await context.agent.patch(`/api/cases/${held.id}/flags`).send({
    isImportant: true,
    isOnHold: true,
  })).status, 400);
  assert.equal((await context.agent.patch(`/api/cases/${held.id}/flags`).send({
    isImportant: false,
    isOnHold: true,
  })).status, 200);

  const listed = await context.agent.get("/api/cases");
  assert.deepEqual(listed.body.cases.map((record) => record.id), [important.id, ordinary.id, held.id]);
  assert.equal(listed.body.cases[2].isOnHold, true);
});

test("bulk creates and deletes cases with validation and attachment cleanup", async (t) => {
  const context = await setup();
  t.after(() => rm(context.directory, { recursive: true, force: true }));
  const invalid = await context.agent.post("/api/cases/bulk").send({
    cases: [{ title: "有效事项", source: "来源" }, { title: "", source: "缺少名称" }],
  });
  assert.equal(invalid.status, 400);
  assert.equal(context.dataStore.data.cases.length, 0);

  const created = await context.agent.post("/api/cases/bulk").send({
    cases: [
      { title: "批量事项一", source: "项目甲；起草人：甲" },
      { title: "批量事项二", source: "项目乙；起草人：乙" },
      { title: "批量事项三", source: "项目丙；起草人：丙" },
    ],
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.cases.length, 3);
  const ids = created.body.cases.map((record) => record.id);

  const invalidDelete = await context.agent.delete("/api/cases/bulk").send({ caseIds: [ids[0], "missing"] });
  assert.equal(invalidDelete.status, 404);
  assert.equal(context.dataStore.data.cases.length, 3);

  const deleted = await context.agent.delete("/api/cases/bulk").send({ caseIds: ids.slice(0, 2) });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.deletedCount, 2);
  assert.deepEqual(context.dataStore.data.cases.map((record) => record.id), [ids[2]]);

  const singleDelete = await context.agent.delete(`/api/cases/${ids[2]}`);
  assert.equal(singleDelete.status, 200);
  assert.equal(singleDelete.body.deletedCount, 1);
  assert.equal(context.dataStore.data.cases.length, 0);
});

test("unlimited case imports allow duplicate titles only after explicit confirmation", async (t) => {
  const context = await setup();
  t.after(() => rm(context.directory, { recursive: true, force: true }));

  const first = await context.agent.post("/api/cases").send({
    title: "同名事项",
    source: "已有来源",
  });
  assert.equal(first.status, 201);

  const duplicate = await context.agent.post("/api/cases").send({
    title: "同名事项",
    source: "新增来源",
  });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.error.code, "DUPLICATE_CASE_TITLE");
  assert.equal(context.dataStore.data.cases.length, 1);

  const confirmed = await context.agent.post("/api/cases").send({
    title: "同名事项",
    source: "新增来源",
    allowDuplicateTitles: ["同名事项"],
  });
  assert.equal(confirmed.status, 201);

  const cases = Array.from({ length: 501 }, (_, index) => ({
    title: `批量事项${index + 1}`,
    source: "批量导入来源",
  }));
  const imported = await context.agent.post("/api/cases/bulk").send({ cases });
  assert.equal(imported.status, 201);
  assert.equal(imported.body.cases.length, 501);

  const duplicateBatch = await context.agent.post("/api/cases/bulk").send({
    cases: [
      { title: "同名事项", source: "已有名称" },
      { title: "同名事项", source: "同批次重复" },
    ],
  });
  assert.equal(duplicateBatch.status, 409);
  const confirmedBatch = await context.agent.post("/api/cases/bulk").send({
    cases: [
      { title: "同名事项", source: "已有名称" },
      { title: "同名事项", source: "同批次重复" },
    ],
    allowDuplicateTitles: ["同名事项"],
  });
  assert.equal(confirmedBatch.status, 201);
  assert.equal(confirmedBatch.body.cases.length, 2);

  const deleted = await context.agent.delete("/api/cases/bulk").send({
    caseIds: imported.body.cases.map((record) => record.id),
  });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.deletedCount, 501);
  assert.equal(context.dataStore.data.cases.length, 4);
});

test("saves case-wide AI analyses and rejects malformed analysis payloads", async (t) => {
  const context = await setup();
  t.after(() => rm(context.directory, { recursive: true, force: true }));
  const record = await newCase(context.agent);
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
  const invalid = await context.agent.put(`/api/cases/${record.id}/analysis`).send({
    analysis: { ...analysis, keyFacts: ["事实", 1] },
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error.code, "INVALID_ANALYSIS");

  const saved = await context.agent.put(`/api/cases/${record.id}/analysis`).send({ analysis });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.case.aiAnalysis, analysis);
  assert.deepEqual(context.dataStore.data.cases[0].aiAnalysis, analysis);
});

test("global search finds case records and step notes", async (t) => {
  const context = await setup();
  t.after(() => rm(context.directory, { recursive: true, force: true }));
  const record = await newCase(context.agent);
  const note = "回归检索标记-采购依据记录";
  await context.agent.patch(`/api/cases/${record.id}/steps/source-register`).send({ note });
  const response = await context.agent.get(`/api/search?q=${encodeURIComponent("回归检索标记")}`);
  assert.equal(response.status, 200);
  assert.ok(response.body.results.some((item) =>
    item.caseId === record.id && item.stepId === "source-register" && item.field === "办理记录",
  ));
});

test("global search includes AI chat history", async (t) => {
  const context = await setup();
  t.after(() => rm(context.directory, { recursive: true, force: true }));
  context.dataStore.data.aiChat = [
    { role: "user", content: "服务器历史检索标记-流程确认" },
    { role: "assistant", content: "普通回复" },
  ];
  const response = await context.agent.get(`/api/search?q=${encodeURIComponent("服务器历史检索标记")}`);
  assert.equal(response.status, 200);
  assert.ok(response.body.results.some((item) =>
    item.chatMessageIndex === 0 && item.chatRole === "user" && item.field === "聊天记录 · 用户提问",
  ));
});

test("file library supports CRUD, global search and deduplication with case attachments", async (t) => {
  const context = await setup();
  t.after(() => rm(context.directory, { recursive: true, force: true }));
  const record = await newCase(context.agent);
  const content = Buffer.from("unique library content search token");

  const added = await context.agent
    .post("/api/library")
    .field("description", "library description token")
    .attach("file", content, { filename: "shared-library.txt", contentType: "text/plain" });
  assert.equal(added.status, 201);
  assert.equal(added.body.reused, false);
  const file = added.body.file;
  assert.equal("localPath" in file, false);
  assert.equal("contentHash" in file, false);

  const duplicate = await context.agent
    .post("/api/library")
    .field("description", "ignored")
    .attach("file", content, { filename: "renamed-copy.txt", contentType: "text/plain" });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.reused, true);
  assert.equal(context.dataStore.data.library.length, 1);

  const differentContent = Buffer.from("unique library content search tokeN");
  assert.equal(differentContent.length, content.length);
  const distinct = await context.agent
    .post("/api/library")
    .field("description", "different file")
    .attach("file", differentContent, { filename: "shared-library.txt", contentType: "text/plain" });
  assert.equal(distinct.status, 201);
  assert.notEqual(distinct.body.file.objectKey, file.objectKey);

  const viewed = await context.agent.get(`/api/library/${file.id}/content`);
  assert.equal(viewed.status, 200);
  assert.equal(viewed.text, content.toString());

  const attachment = await context.agent
    .post(`/api/cases/${record.id}/steps/source-register/attachments`)
    .attach("file", content, { filename: "case-copy.txt", contentType: "text/plain" });
  assert.equal(attachment.status, 201);
  assert.equal(attachment.body.attachment.objectKey, file.objectKey);
  assert.equal(attachment.body.attachment.contentHash, context.dataStore.data.library[0].contentHash);

  const removedCase = await context.agent.delete(`/api/cases/${record.id}`);
  assert.equal(removedCase.status, 200);
  assert.equal(removedCase.body.preservedAttachmentCount, 1);
  const remainingCase = await newCase(context.agent);
  const remainingAttachment = await context.agent
    .post(`/api/cases/${remainingCase.id}/steps/source-register/attachments`)
    .attach("file", content, { filename: "case-copy.txt", contentType: "text/plain" });
  assert.equal(remainingAttachment.body.attachment.objectKey, file.objectKey);

  const search = await context.agent.get("/api/search").query({ q: "unique library content search token" });
  assert.equal(search.body.results.some((item) => item.libraryFileId === file.id && item.field === "文件库内容"), true);

  const updated = await context.agent.patch(`/api/library/${file.id}`).send({
    filename: "updated-library.txt",
    description: "updated description token",
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.file.filename, "updated-library.txt");
  assert.equal((await context.agent.get("/api/search").query({ q: "updated description token" })).body.results
    .some((item) => item.libraryFileId === file.id), true);

  const deleted = await context.agent.delete(`/api/library/${file.id}`);
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.preservedSharedContent, true);
  assert.equal(context.dataStore.data.library.length, 1);

  const deletedAttachment = await context.agent
    .delete(`/api/cases/${remainingCase.id}/steps/source-register/attachments/${remainingAttachment.body.attachment.id}`)
    .send({ confirm: true });
  assert.equal(deletedAttachment.status, 200);
  assert.equal(deletedAttachment.body.cleanupError, null);
  assert.equal((await context.agent.delete(`/api/library/${distinct.body.file.id}`)).status, 200);
  assert.equal(context.dataStore.data.library.length, 0);
});

test("a completed current step permits the next sequential step", async (t) => {
  const context = await setup();
  t.after(() => rm(context.directory, { recursive: true, force: true }));
  const record = await newCase(context.agent);
  const saved = await context.agent.patch(`/api/cases/${record.id}/steps/source-register`).send({ note: "已核对来源记录" });
  assert.equal(saved.status, 200);
  const completed = await context.agent.post(`/api/cases/${record.id}/steps/source-register/complete`).send({});
  assert.equal(completed.status, 200);
  const next = await context.agent.patch(`/api/cases/${record.id}/steps/source-verify`).send({ note: "已核对事项信息" });
  assert.equal(next.status, 200);
});

test("procurement mode steps are configurable, snapshotted, and server-enforced in order", async (t) => {
  const context = await setup();
  t.after(() => rm(context.directory, { recursive: true, force: true }));

  const settings = await context.agent.get("/api/settings/procurement");
  assert.equal(settings.body.modes.length, 5);
  const config = await context.agent.get("/api/config");
  assert.ok(config.body.handlingPaths.some((path) => path.id === "protocol-purchase" && path.title === "协议采购"));
  const customized = settings.body.modes.map((mode) => ({
    ...mode,
    steps: mode.id === "direct-delegation"
      ? [
          { title: "测试采购步骤一", guidance: "记录第一步" },
          { title: "测试采购步骤二", guidance: "记录第二步" },
        ]
      : [{ title: `${mode.title}自定义步骤`, guidance: "按本单位配置记录" }],
  }));
  const savedSettings = await context.agent.put("/api/settings/procurement").send({ modes: customized });
  assert.equal(savedSettings.status, 200);

  const record = await newCase(context.agent);
  for (const [stepId, note] of [
    ["source-register", "登记来源"],
    ["source-verify", "核实事项"],
  ]) {
    assert.equal((await context.agent.patch(`/api/cases/${record.id}/steps/${stepId}`).send({ note })).status, 200);
    assert.equal((await context.agent.post(`/api/cases/${record.id}/steps/${stepId}/complete`).send({})).status, 200);
  }
  const assignment = await context.agent.patch(`/api/cases/${record.id}/steps/process-assign`).send({
    note: "已明确承办安排",
    handlingPath: "direct-delegation",
  });
  assert.equal(assignment.status, 200);
  assert.equal((await context.agent.post(`/api/cases/${record.id}/steps/process-assign/complete`).send({})).status, 200);
  const updatedModes = customized.map((mode) => mode.id === "direct-delegation"
    ? { ...mode, steps: [{ title: "更新后的新流程", guidance: "仅供新事项使用" }] }
    : mode);
  assert.equal((await context.agent.put("/api/settings/procurement").send({ modes: updatedModes })).status, 200);

  const detail = await context.agent.get(`/api/cases/${record.id}`);
  const procurementSteps = detail.body.case.steps.find((step) => step.id === "process-handle").procurementSteps;
  assert.equal(procurementSteps.length, 2);

  const protocolCase = await newCase(context.agent);
  for (const [stepId, note] of [
    ["source-register", "登记来源"],
    ["source-verify", "核实事项"],
  ]) {
    assert.equal((await context.agent.patch(`/api/cases/${protocolCase.id}/steps/${stepId}`).send({ note })).status, 200);
    assert.equal((await context.agent.post(`/api/cases/${protocolCase.id}/steps/${stepId}/complete`).send({})).status, 200);
  }
  await context.agent.patch(`/api/cases/${protocolCase.id}/steps/process-assign`).send({
    note: "已明确承办安排",
    handlingPath: "protocol-purchase",
  });
  assert.equal((await context.agent.post(`/api/cases/${protocolCase.id}/steps/process-assign/complete`).send({})).status, 200);
  const protocolDetail = await context.agent.get(`/api/cases/${protocolCase.id}`);
  const protocolSteps = protocolDetail.body.case.steps.find((step) => step.id === "process-handle").procurementSteps;
  assert.equal(protocolSteps.length, 1);
  assert.equal(protocolSteps[0].title, "协议采购自定义步骤");

  const skipped = await context.agent
    .post(`/api/cases/${record.id}/procurement-steps/${procurementSteps[1].id}/complete`)
    .send({});
  assert.equal(skipped.status, 409);
  assert.equal(skipped.body.error.code, "PROCUREMENT_STEP_NOT_CURRENT");

  await context.agent.patch(`/api/cases/${record.id}/steps/process-handle`).send({ note: "总办理记录" });
  const parentBlocked = await context.agent.post(`/api/cases/${record.id}/steps/process-handle/complete`).send({});
  assert.equal(parentBlocked.status, 409);
  assert.equal(parentBlocked.body.error.code, "PROCUREMENT_STEPS_INCOMPLETE");

  await context.agent.patch(`/api/cases/${record.id}/procurement-steps/${procurementSteps[0].id}`).send({ note: "完成第一项记录" });
  assert.equal((await context.agent.post(`/api/cases/${record.id}/procurement-steps/${procurementSteps[0].id}/complete`).send({})).status, 200);
  await context.agent.patch(`/api/cases/${record.id}/procurement-steps/${procurementSteps[1].id}`).send({ note: "完成第二项记录" });
  assert.equal((await context.agent.post(`/api/cases/${record.id}/procurement-steps/${procurementSteps[1].id}/complete`).send({})).status, 200);
  assert.equal((await context.agent.post(`/api/cases/${record.id}/steps/process-handle/complete`).send({})).status, 200);
  await context.agent.patch(`/api/cases/${record.id}/steps/process-check`).send({ note: "复核办理情况" });
  assert.equal((await context.agent.post(`/api/cases/${record.id}/steps/process-check/complete`).send({})).status, 200);

  const returned = await context.agent
    .post(`/api/cases/${record.id}/procurement-steps/${procurementSteps[0].id}/reopen`)
    .send({ confirm: true });
  assert.equal(returned.status, 200);
  const returnedSteps = returned.body.case.steps;
  assert.equal(returnedSteps.find((step) => step.id === "process-handle").status, "pending");
  assert.equal(returnedSteps.find((step) => step.id === "process-check").status, "pending");
  const returnedProcurementSteps = returnedSteps.find((step) => step.id === "process-handle").procurementSteps;
  assert.equal(returnedProcurementSteps[0].status, "pending");
  assert.equal(returnedProcurementSteps[0].note, "完成第一项记录");
  assert.equal(returnedProcurementSteps[1].status, "pending");
  assert.equal(returnedProcurementSteps[1].note, "完成第二项记录");
  const revised = await context.agent
    .patch(`/api/cases/${record.id}/procurement-steps/${procurementSteps[0].id}`)
    .send({ note: "已修改第一项记录" });
  assert.equal(revised.status, 200);
  assert.equal(revised.body.case.steps.find((step) => step.id === "process-handle").procurementSteps[0].note, "已修改第一项记录");
});

test("procurement substeps store and manage their own attachments", async (t) => {
  const context = await setup();
  t.after(() => rm(context.directory, { recursive: true, force: true }));
  const record = await newCase(context.agent);

  for (const [stepId, note] of [
    ["source-register", "登记来源"],
    ["source-verify", "核实事项"],
  ]) {
    assert.equal((await context.agent.patch(`/api/cases/${record.id}/steps/${stepId}`).send({ note })).status, 200);
    assert.equal((await context.agent.post(`/api/cases/${record.id}/steps/${stepId}/complete`).send({})).status, 200);
  }
  await context.agent.patch(`/api/cases/${record.id}/steps/process-assign`).send({
    note: "已明确承办安排",
    handlingPath: "direct-delegation",
  });
  assert.equal((await context.agent.post(`/api/cases/${record.id}/steps/process-assign/complete`).send({})).status, 200);

  const detail = await context.agent.get(`/api/cases/${record.id}`);
  const procurementSteps = detail.body.case.steps.find((step) => step.id === "process-handle").procurementSteps;
  const firstStep = procurementSteps[0];
  const secondStep = procurementSteps[1];
  const firstUpload = await context.agent
    .post(`/api/cases/${record.id}/steps/process-handle/attachments?procurementStepId=${firstStep.id}`)
    .attach("file", Buffer.from("第一步依据"), { filename: "first.txt", contentType: "text/plain" });
  const secondUpload = await context.agent
    .post(`/api/cases/${record.id}/steps/process-handle/attachments?procurementStepId=${secondStep.id}`)
    .attach("file", Buffer.from("第二步依据"), { filename: "second.txt", contentType: "text/plain" });

  assert.equal(firstUpload.status, 201);
  assert.equal(secondUpload.status, 201);
  assert.deepEqual(firstUpload.body.case.steps.find((step) => step.id === "process-handle").attachments, []);
  const refreshedSteps = firstUpload.body.case.steps.find((step) => step.id === "process-handle").procurementSteps;
  assert.equal(refreshedSteps[0].attachments[0].filename, "first.txt");
  assert.equal(refreshedSteps[1].attachments.length, 0);
  assert.equal(refreshedSteps[0].attachments[0].extractedText, undefined);
  assert.equal(refreshedSteps[0].attachments[0].localPath, undefined);

  const downloaded = await context.agent.get(`/api/cases/${record.id}/attachments/${firstUpload.body.attachment.id}`);
  assert.equal(downloaded.status, 200);
  assert.match(downloaded.headers["content-disposition"], /first\.txt/);
  const removed = await context.agent
    .delete(`/api/cases/${record.id}/steps/process-handle/attachments/${firstUpload.body.attachment.id}?procurementStepId=${firstStep.id}`)
    .send({ confirm: true });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.case.steps.find((step) => step.id === "process-handle").procurementSteps[0].attachments.length, 0);
});

test("failed OSS JSON sync is visible and retryable", async (t) => {
  let shouldFail = true;
  const client = {
    async put() {
      if (shouldFail) {
        shouldFail = false;
        throw new Error("private provider error");
      }
    },
  };
  const context = await setup({ ossClientPromise: client, env: {
    OSS_REGION: "test-region",
    OSS_BUCKET: "private-test-bucket",
    OSS_ACCESS_KEY_ID: "not-a-real-key",
    OSS_ACCESS_KEY_SECRET: "not-a-real-secret",
  } });
  t.after(() => rm(context.directory, { recursive: true, force: true }));
  const created = await newCase(context.agent);
  assert.equal(created.id.length > 0, true);
  const failed = await context.agent.get("/api/cases");
  assert.equal(failed.body.sync.status, "failed");
  assert.match(failed.body.sync.message, /OSS 同步失败/);
  const retried = await context.agent.post("/api/sync/retry").send({});
  assert.equal(retried.status, 200);
  assert.equal(retried.body.sync.status, "success");
});

test("unconfigured AI returns an explicit error and creates no analysis", async (t) => {
  const context = await setup();
  t.after(() => rm(context.directory, { recursive: true, force: true }));
  const record = await newCase(context.agent);
  const upload = await context.agent
    .post(`/api/cases/${record.id}/steps/source-register/attachments`)
    .attach("file", Buffer.from("虚构的测试材料"), { filename: "sample.txt", contentType: "text/plain" });
  assert.equal(upload.status, 201);
  assert.equal(upload.body.attachment.localPath, undefined);
  assert.equal(upload.body.case.steps[0].attachments[0].extractedText, undefined);
  const attachmentId = upload.body.attachment.id;
  const response = await context.agent
    .post(`/api/cases/${record.id}/steps/source-register/attachments/${attachmentId}/analyze`)
    .send({});
  assert.equal(response.status, 503);
  assert.equal(response.body.error.code, "AI_NOT_CONFIGURED");
  const stored = context.dataStore.data.cases[0].steps[0].attachments[0];
  assert.equal(stored.analysis, null);
});

test("uploads Office, image and compressed attachments while rejecting unsupported files", async (t) => {
  const context = await setup();
  t.after(() => rm(context.directory, { recursive: true, force: true }));
  const config = await context.agent.get("/api/config");
  assert.equal(config.body.fileLimitBytes, 100 * 1024 * 1024);
  const record = await newCase(context.agent);

  const office = await context.agent
    .post(`/api/cases/${record.id}/steps/source-register/attachments`)
    .attach("file", Buffer.from("office content"), {
      filename: "report.docx",
      contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });
  const archive = await context.agent
    .post(`/api/cases/${record.id}/steps/source-register/attachments`)
    .attach("file", Buffer.from("archive content"), { filename: "materials.7z", contentType: "application/x-7z-compressed" });
  const raster = await context.agent
    .post(`/api/cases/${record.id}/steps/source-register/attachments`)
    .attach("file", Buffer.from("image content"), { filename: "photo.avif", contentType: "image/avif" });
  const vector = await context.agent
    .post(`/api/cases/${record.id}/steps/source-register/attachments`)
    .attach("file", Buffer.from("<svg/>"), { filename: "diagram.svg", contentType: "image/svg+xml" });
  const cameraRaw = await context.agent
    .post(`/api/cases/${record.id}/steps/source-register/attachments`)
    .attach("file", Buffer.from("raw image content"), { filename: "camera.cr3", contentType: "application/octet-stream" });
  const unsupported = await context.agent
    .post(`/api/cases/${record.id}/steps/source-register/attachments`)
    .attach("file", Buffer.from("not allowed"), { filename: "program.exe", contentType: "application/octet-stream" });

  assert.equal(office.status, 201);
  assert.equal(archive.status, 201);
  assert.equal(raster.status, 201);
  assert.equal(vector.status, 201);
  assert.equal(cameraRaw.status, 201);
  assert.equal(unsupported.status, 400);
  assert.equal(unsupported.body.error.code, "UNSUPPORTED_FILE_TYPE");
  assert.match(office.body.attachment.contentType, /openxmlformats/);
  assert.equal(raster.body.attachment.contentType, "image/avif");
  assert.equal(vector.body.attachment.contentType, "image/svg+xml");
  const download = await context.agent.get(`/api/cases/${record.id}/attachments/${office.body.attachment.id}`);
  assert.match(download.headers["content-disposition"], /^attachment;/);
});

test("service worker caches same-origin app assets but leaves OSS requests to the browser", async () => {
  const source = await readFile(new URL("../public/sw.js", import.meta.url), "utf8");
  const listeners = new Map();
  const context = {
    self: {
      location: { origin: "https://app.example.test", href: "https://app.example.test/banshi/sw.js" },
      registration: { scope: "https://app.example.test/banshi/" },
      clients: { claim() {} },
      skipWaiting() {},
      addEventListener(name, callback) { listeners.set(name, callback); },
    },
    caches: {
      match: async () => null,
      open: async () => ({ addAll: async () => {}, put: async () => {} }),
      keys: async () => ["casework-static-v1"],
      delete: async () => true,
    },
    URL,
    fetch: async () => ({ ok: true, type: "basic", clone() { return this; } }),
    Promise,
  };
  vm.runInNewContext(source, context);

  const staticRequest = { request: { method: "GET", url: "https://app.example.test/assets/app.js" }, respondWith(value) { this.response = value; } };
  listeners.get("fetch")(staticRequest);
  assert.ok(staticRequest.response, "static GET should use the static cache strategy");

  const ossRequest = { request: { method: "GET", url: "https://bucket.oss-cn-hangzhou.aliyuncs.com/casework/data/cases.json" }, respondWith(value) { this.response = value; } };
  listeners.get("fetch")(ossRequest);
  assert.equal(ossRequest.response, undefined, "OSS data should not be cached by the app service worker");
});
