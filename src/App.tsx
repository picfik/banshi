import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChangeEvent, FocusEvent, FormEvent } from "react";
import { ApiError, api, getAttachmentUrl, jsonBody } from "./api";
import { aiProviders, getDefaultAiPreferences, type AiPreferences, type ChatTurn } from "./ai-presets";
import { plainToRichText, richTextToPlain, sanitizeRichText } from "./rich-text";
import type { Attachment, CalendarEvent, CaseRecord, DailyEntryKind, DailyList, HandlingPath, LibraryFile, Note, ProcurementMode, ProcurementStep, Stage, Step, SyncStatus, TemporaryTodo } from "./types";
import {
  getInlinePreviewContentType,
  MAX_ATTACHMENT_SIZE_BYTES,
  SUPPORTED_ATTACHMENT_EXTENSIONS,
} from "../shared/attachments.js";

type CaseResponse = { case: CaseRecord; sync: SyncStatus };
type CasesResponse = { cases: CaseRecord[]; sync: SyncStatus };
type SearchResult = {
  caseId: string | null;
  libraryFileId?: string;
  noteId?: string;
  dailyDate?: string;
  fileName?: string;
  caseTitle: string;
  stepId: string | null;
  stepTitle: string | null;
  field: string;
  snippet: string;
};
type NotebookLaunch = { noteId: string | null; caseId: string | null };
type ConfigResponse = {
  username: string;
  stages: Stage[];
  handlingPaths: HandlingPath[];
  procurementModes: ProcurementMode[];
  aiPreferences: AiPreferences;
  aiEnabled: boolean;
  fileLimitBytes: number;
};
type AuditEntry = { id: string; actor: string; action: string; caseId: string; detail: Record<string, unknown>; at: string };
const AI_SUPPORTED_EXTENSIONS = new Set([
  ".pdf", ".txt",
  ".doc", ".dot", ".docx", ".docm", ".dotx", ".dotm", ".docb",
  ".xls", ".xlt", ".xla", ".xlsx", ".xlsm", ".xlsb", ".xltx", ".xltm", ".xlam", ".csv", ".tsv",
  ".ppt", ".pot", ".pps", ".ppa", ".pptx", ".pptm", ".potx", ".potm", ".ppsx", ".ppsm", ".ppam",
  ".odp", ".odt", ".ods", ".rtf", ".html", ".htm", ".xml",
]);
const ATTACHMENT_ACCEPT = [...SUPPORTED_ATTACHMENT_EXTENSIONS, "image/*"].join(",");

function getNotebookLaunch(): NotebookLaunch | null {
  const params = new URLSearchParams(window.location.search);
  const noteId = params.get("notebookNote");
  const caseId = params.get("notebookCase");
  return noteId || caseId ? { noteId, caseId } : null;
}

function getNotebookUrl(noteId: string | null, caseId: string): string {
  const url = new URL(window.location.href);
  url.searchParams.delete("notebookNote");
  url.searchParams.delete("notebookCase");
  if (noteId) url.searchParams.set("notebookNote", noteId);
  url.searchParams.set("notebookCase", caseId);
  return url.toString();
}

function isAiSupportedAttachment(attachment: Attachment): boolean {
  const extension = attachment.filename.slice(attachment.filename.lastIndexOf(".")).toLowerCase();
  return attachment.contentType === "application/pdf" || AI_SUPPORTED_EXTENSIONS.has(extension);
}

function formatTime(value: string | null): string {
  if (!value) return "—";
  return new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
}

function toDateKey(date = new Date()): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function noteDateKey(note: Note): string {
  if (note.listDate) return note.listDate;
  const created = new Date(note.createdAt);
  return Number.isNaN(created.getTime()) ? toDateKey() : toDateKey(created);
}

function statusLabel(status: SyncStatus["status"]): string {
  return {
    success: "OSS 同步成功",
    failed: "OSS 同步失败",
    syncing: "同步中",
    not_configured: "OSS 未配置",
  }[status];
}

function getCaseProgress(record: CaseRecord) {
  const procurementSteps = record.steps.find((step) => step.id === "process-handle")?.procurementSteps ?? [];
  const done = record.steps.filter((step) => step.status === "completed").length +
    procurementSteps.filter((step) => step.status === "completed").length;
  const total = record.steps.length + procurementSteps.length;
  return { done, total, percent: total > 0 ? Math.round(done / total * 100) : 0 };
}

function getCaseCategory(record: CaseRecord) {
  if (record.isOnHold) return "held";
  const progress = getCaseProgress(record);
  if (progress.done === 0) return "pending";
  if (progress.done === progress.total) return "completed";
  return "handling";
}

function getCaseAttachments(record: CaseRecord): Attachment[] {
  return record.steps.flatMap((step) => [
    ...step.attachments,
    ...(step.procurementSteps ?? []).flatMap((procurementStep) => procurementStep.attachments ?? []),
  ]);
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character] ?? character);
}

function normalizeDueDate(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  const match = /^(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})$/.exec(text);
  if (!match) return text;
  return `${match[1]}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}`;
}

function distanceInMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (value: number) => value * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function parseIcs(text: string, source: string): CalendarEvent[] {
  const events: CalendarEvent[] = [];
  let current: Partial<CalendarEvent> | null = null;
  const normalize = (value: string) => {
    const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/.exec(value);
    if (match) return `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}`;
    const day = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
    return day ? `${day[1]}-${day[2]}-${day[3]}` : value;
  };
  for (const rawLine of text.replace(/\r\n/g, "\n").split("\n")) {
    const line = rawLine.replace(/^ +/, "");
    if (line === "BEGIN:VEVENT") {
      current = { id: crypto.randomUUID(), source, allDay: false };
    } else if (line === "END:VEVENT" && current) {
      if (typeof current.title === "string" && typeof current.start === "string") {
        events.push({
          id: current.id ?? crypto.randomUUID(),
          title: current.title,
          start: current.start,
          end: current.end ?? current.start,
          location: current.location ?? "",
          source,
          allDay: Boolean(current.allDay),
        });
      }
      current = null;
    } else if (current && line.includes(":")) {
      const separator = line.indexOf(":");
      const key = line.slice(0, separator).split(";")[0].toUpperCase();
      const value = line.slice(separator + 1).replace(/\\,/g, ",").replace(/\\n/g, "\n");
      if (key === "SUMMARY") current.title = value;
      if (key === "LOCATION") current.location = value;
      if (key === "DTSTART") {
        current.start = normalize(value);
        current.allDay = value.length === 8;
      }
      if (key === "DTEND") current.end = normalize(value);
    }
  }
  return events;
}

function App() {
  const [notebookLaunch] = useState(getNotebookLaunch);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [cases, setCases] = useState<CaseRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedCase, setSelectedCase] = useState<CaseRecord | null>(null);
  const [sync, setSync] = useState<SyncStatus>({ status: "not_configured", message: "等待加载", updatedAt: null });
  const [config, setConfig] = useState<ConfigResponse | null>(null);
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [pathDraft, setPathDraft] = useState("");
  const [procurementNoteDraft, setProcurementNoteDraft] = useState("");
  const [settingsPage, setSettingsPage] = useState<"procurement" | "ai" | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<CaseRecord | null>(null);
  const [caseListPage, setCaseListPage] = useState(false);
  const [libraryPage, setLibraryPage] = useState(false);
  const [caseListNotice, setCaseListNotice] = useState("");
  const [libraryFiles, setLibraryFiles] = useState<LibraryFile[]>([]);
  const [notes, setNotes] = useState<Note[]>([]);
  const [dailyLists, setDailyLists] = useState<DailyList[]>([]);
  const [today, setToday] = useState(() => toDateKey());
  const [notebookPage, setNotebookPage] = useState(() => notebookLaunch !== null);
  const [libraryNotice, setLibraryNotice] = useState("");
  const [selectedCaseIds, setSelectedCaseIds] = useState<string[]>([]);
  const [auditChecklistOpen, setAuditChecklistOpen] = useState(false);
  const [uploadStatus, setUploadStatus] = useState<{ targetId: string; message: string } | null>(null);
  const [imagePreview, setImagePreview] = useState<{ filename: string; url: string; downloadUrl: string } | null>(null);
  const [imagePreviewError, setImagePreviewError] = useState(false);
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [online, setOnline] = useState(navigator.onLine);
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [autoSaveStatus, setAutoSaveStatus] = useState("");
  const [caseFilter, setCaseFilter] = useState<"all" | "pending" | "handling" | "completed" | "held">("all");
  const [todos, setTodos] = useState<TemporaryTodo[]>([]);
  const [todoOpen, setTodoOpen] = useState(false);
  const [todoEditing, setTodoEditing] = useState<TemporaryTodo | null>(null);
  const [todoReminderOpen, setTodoReminderOpen] = useState(false);
  const [todoFilter, setTodoFilter] = useState<"pending" | "completed">("pending");
  const [calendarEvents, setCalendarEvents] = useState<CalendarEvent[]>([]);
  const [chatOpen, setChatOpen] = useState(false);
  const [chatMessages, setChatMessages] = useState<ChatTurn[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [chatBusy, setChatBusy] = useState(false);
  const [ocrBusy, setOcrBusy] = useState(false);
  const [locationAlerts, setLocationAlerts] = useState(false);
  const [selectionMenu, setSelectionMenu] = useState<{ text: string; x: number; y: number } | null>(null);
  const [hiddenAnalysisIds, setHiddenAnalysisIds] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem("banshi-hidden-analysis") ?? "[]") as string[];
    } catch {
      return [];
    }
  });
  const [hiddenCaseAnalysisIds, setHiddenCaseAnalysisIds] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem("banshi-hidden-case-analysis") ?? "[]") as string[];
    } catch {
      return [];
    }
  });

  const currentStep = useMemo(
    () => selectedCase?.steps.find((step) => step.status !== "completed") ?? null,
    [selectedCase],
  );
  const activeStep = selectedCase
    ? selectedCase.steps.find((step) => step.id === selectedStepId) ?? currentStep
    : null;
  const currentProcurementStep = activeStep?.procurementSteps?.find((step) => step.status !== "completed") ?? null;
  const selectedHandlingPath = config?.handlingPaths.find((path) =>
    path.id === (activeStep?.id === "process-assign" ? pathDraft : selectedCase?.handlingPath),
  );
  const associatedNote = selectedCase
    ? notes.filter((note) => note.caseId === selectedCase.id)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0] ?? null
    : null;

  const handleError = useCallback((reason: unknown) => {
    setError(reason instanceof Error ? reason.message : "操作失败，请重试");
  }, []);

  const refreshCases = useCallback(async (caseId: string | null) => {
    const result = await api<CasesResponse>("/api/cases");
    setCases(result.cases);
    setSync(result.sync);
    if (caseId) {
      const detail = await api<CaseResponse>(`/api/cases/${caseId}`);
      setSelectedCase(detail.case);
      setSelectedId(detail.case.id);
      setSync(detail.sync);
      const firstPending = detail.case.steps.find((step) => step.status !== "completed");
      setSelectedStepId((current) => {
        const selected = detail.case.steps.find((step) => step.id === current);
        return selected && selected.status !== "completed"
          ? selected.id
          : firstPending?.id ?? detail.case.steps.at(-1)?.id ?? null;
      });
    } else {
      setSelectedCase(null);
      setSelectedId(null);
    }
  }, []);

  const loadWorkspace = useCallback(async () => {
    setLoading(true);
    try {
      const ensured = await api<{ lists: DailyList[]; today: string }>("/api/daily-lists/ensure", {
        method: "POST",
        body: jsonBody({}),
      });
      setDailyLists(ensured.lists);
      setToday(ensured.today);
      const cfg = await api<ConfigResponse>("/api/config");
      setConfig(cfg);
      const todoResult = await api<{ todos: TemporaryTodo[] }>("/api/todos");
      setTodos(todoResult.todos);
      const libraryResult = await api<{ files: LibraryFile[] }>("/api/library");
      setLibraryFiles(libraryResult.files);
      const noteResult = await api<{ notes: Note[] }>("/api/notes");
      setNotes(noteResult.notes);
      const calendarResult = await api<{ events: CalendarEvent[] }>("/api/calendar/events");
      setCalendarEvents(calendarResult.events);
      const chatResult = await api<{ messages: ChatTurn[] }>("/api/ai/chat");
      setChatMessages(chatResult.messages);
      await refreshCases(null);
      setError("");
    } catch (reason) {
      handleError(reason);
    } finally {
      setLoading(false);
    }
  }, [handleError, refreshCases]);

  useEffect(() => {
    void loadWorkspace();
  }, [loadWorkspace]);

  useEffect(() => {
    const checkDate = () => {
      const current = toDateKey();
      if (current === today) return;
      void api<{ lists: DailyList[]; today: string }>("/api/daily-lists/ensure", {
        method: "POST",
        body: jsonBody({ date: current }),
      })
        .then((result) => {
          setDailyLists(result.lists);
          setToday(result.today);
          return loadWorkspace();
        })
        .catch(handleError);
    };
    const timer = window.setInterval(checkDate, 60 * 1000);
    document.addEventListener("visibilitychange", checkDate);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", checkDate);
    };
  }, [handleError, loadWorkspace, today]);

  useEffect(() => {
    if (!locationAlerts || !navigator.geolocation) return;
    const triggered = new Set<string>();
    const watchId = navigator.geolocation.watchPosition((position) => {
      for (const todo of todos) {
        const location = todo.location;
        if (todo.isCompleted || !location || location.lat === null || location.lng === null || triggered.has(todo.id)) continue;
        const distance = distanceInMeters(
          position.coords.latitude, position.coords.longitude,
          location.lat, location.lng,
        );
        if (distance > location.radiusMeters) continue;
        triggered.add(todo.id);
        const message = `已到达提醒位置：${location.label}`;
        if ("Notification" in window && Notification.permission === "granted") {
          new Notification(todo.title, { body: message });
        } else {
          window.alert(`${todo.title}\n${message}`);
        }
      }
    }, () => undefined, { enableHighAccuracy: true, maximumAge: 60000 });
    return () => navigator.geolocation.clearWatch(watchId);
  }, [locationAlerts, todos]);

  useEffect(() => {
    const handleSelection = () => {
      const selection = window.getSelection();
      const text = selection?.toString().trim() ?? "";
      if (!text) {
        setSelectionMenu(null);
        return;
      }
      const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
      if (!range) return;
      const rect = range.getBoundingClientRect();
      setSelectionMenu({
        text: text.slice(0, 160),
        x: Math.min(window.innerWidth - 150, Math.max(8, rect.left + rect.width / 2)),
        y: Math.max(8, rect.bottom + 8),
      });
    };
    document.addEventListener("mouseup", handleSelection);
    document.addEventListener("keyup", handleSelection);
    return () => {
      document.removeEventListener("mouseup", handleSelection);
      document.removeEventListener("keyup", handleSelection);
    };
  }, []);

  useEffect(() => {
    if (todos.length === 0) return;
    const checkReminders = () => {
      const now = new Date();
      const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
      const due = todos.filter((todo) => {
        if (todo.isCompleted) return false;
        const due = new Date(`${todo.dueDate}T23:59:59`);
        const remainingDays = Math.ceil((due.getTime() - now.getTime()) / 86400000);
        return remainingDays >= 0 && remainingDays <= 3;
      });
      if (due.length === 0) return;
      const remindedKey = `banshi-todo-reminded-${today}`;
      const alreadyReminded = JSON.parse(localStorage.getItem(remindedKey) ?? "[]") as string[];
      const newReminders = due.filter((todo) => !alreadyReminded.includes(todo.id));
      if (newReminders.length === 0) return;
      localStorage.setItem(remindedKey, JSON.stringify([...alreadyReminded, ...newReminders.map((todo) => todo.id)]));
      setTodoReminderOpen(true);
    };
    checkReminders();
    const timer = window.setInterval(checkReminders, 60 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, [todos]);

  useEffect(() => {
    const onlineChange = () => setOnline(navigator.onLine);
    const syncChange = (event: Event) => setSync((event as CustomEvent<SyncStatus>).detail);
    const installAvailable = (event: Event) => {
      event.preventDefault();
      setInstallPrompt(event as BeforeInstallPromptEvent);
    };
    window.addEventListener("online", onlineChange);
    window.addEventListener("offline", onlineChange);
    window.addEventListener("oss-sync-status", syncChange);
    window.addEventListener("beforeinstallprompt", installAvailable);
    return () => {
      window.removeEventListener("online", onlineChange);
      window.removeEventListener("offline", onlineChange);
      window.removeEventListener("oss-sync-status", syncChange);
      window.removeEventListener("beforeinstallprompt", installAvailable);
    };
  }, []);

  useEffect(() => {
    setNoteDraft(activeStep?.note ?? "");
  }, [activeStep?.id, activeStep?.note]);

  useEffect(() => {
    setPathDraft(selectedCase?.handlingPath ?? "");
  }, [selectedCase?.id, selectedCase?.handlingPath, activeStep?.id]);

  useEffect(() => {
    setProcurementNoteDraft(currentProcurementStep?.note ?? "");
  }, [currentProcurementStep?.id, currentProcurementStep?.note]);

  useEffect(() => {
    if (
      !selectedCase || !activeStep || activeStep.status === "completed" || !online ||
      (noteDraft === activeStep.note && (activeStep.id !== "process-assign" || pathDraft === (selectedCase.handlingPath ?? "")))
    ) return;

    setAutoSaveStatus("正在实时保存…");
    const timer = window.setTimeout(() => {
      void api<CaseResponse>(`/api/cases/${selectedCase.id}/steps/${activeStep.id}`, {
        method: "PATCH",
        body: jsonBody({
          note: noteDraft,
          ...(activeStep.id === "process-assign" ? { handlingPath: pathDraft } : {}),
        }),
      }).then((result) => {
        setSelectedCase(result.case);
        setSync(result.sync);
        setAutoSaveStatus("已实时保存");
      }).catch((reason) => {
        setAutoSaveStatus(reason instanceof Error ? `保存失败：${reason.message}` : "保存失败，请检查网络");
      });
    }, 700);

    return () => window.clearTimeout(timer);
  }, [selectedCase, activeStep, noteDraft, pathDraft, online]);

  useEffect(() => {
    if (
      !selectedCase || !currentProcurementStep || currentProcurementStep.status === "completed" || !online ||
      procurementNoteDraft === currentProcurementStep.note
    ) return;

    setAutoSaveStatus("正在实时保存…");
    const timer = window.setTimeout(() => {
      void api<CaseResponse>(
        `/api/cases/${selectedCase.id}/procurement-steps/${currentProcurementStep.id}`,
        { method: "PATCH", body: jsonBody({ note: procurementNoteDraft }) },
      ).then((result) => {
        setSelectedCase(result.case);
        setSync(result.sync);
        setAutoSaveStatus("已实时保存");
      }).catch((reason) => {
        setAutoSaveStatus(reason instanceof Error ? `保存失败：${reason.message}` : "保存失败，请检查网络");
      });
    }, 700);

    return () => window.clearTimeout(timer);
  }, [selectedCase, currentProcurementStep, procurementNoteDraft, online]);

  async function createCase(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const payload = {
      title: form.get("title"),
      source: form.get("source"),
      description: form.get("description"),
    };
    setBusy(true);
    setError("");
    try {
      let result: CaseResponse;
      try {
        result = await api<CaseResponse>("/api/cases", { method: "POST", body: jsonBody(payload) });
      } catch (reason) {
        if (!(reason instanceof ApiError) || reason.code !== "DUPLICATE_CASE_TITLE") throw reason;
        if (!window.confirm(`${reason.message}\n\n仍要新增这个事项吗？`)) return;
        result = await api<CaseResponse>("/api/cases", {
          method: "POST",
          body: jsonBody({ ...payload, allowDuplicateTitles: [String(payload.title).trim()] }),
        });
      }
      setCreateOpen(false);
      await refreshCases(result.case.id);
    } catch (reason) {
      handleError(reason);
    } finally {
      setBusy(false);
    }
  }

  async function selectCase(record: CaseRecord) {
    setBusy(true);
    setError("");
    try {
      const result = await api<CaseResponse>(`/api/cases/${record.id}`);
      setCaseListPage(false);
      setSelectedId(record.id);
      setSelectedCase(result.case);
      setSync(result.sync);
      setSelectedStepId(result.case.steps.find((step) => step.status !== "completed")?.id ?? result.case.steps.at(-1)?.id ?? null);
    } catch (reason) {
      handleError(reason);
    } finally {
      setBusy(false);
    }
  }

  async function runStepAction(action: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await action();
      await refreshCases(selectedId);
    } catch (reason) {
      handleError(reason);
    } finally {
      setBusy(false);
    }
  }

  async function completeStep() {
    if (!selectedCase || !activeStep) return;
    if (!window.confirm(`确认完成“${activeStep.title}”？完成后才能进入下一步。`)) return;
    await runStepAction(async () => {
      if (
        noteDraft !== activeStep.note ||
        (activeStep.id === "process-assign" && pathDraft !== (selectedCase.handlingPath ?? ""))
      ) {
        await api(`/api/cases/${selectedCase.id}/steps/${activeStep.id}`, {
          method: "PATCH",
          body: jsonBody({
            note: noteDraft,
            ...(activeStep.id === "process-assign" ? { handlingPath: pathDraft } : {}),
          }),
        });
      }
      await api(`/api/cases/${selectedCase.id}/steps/${activeStep.id}/complete`, { method: "POST", body: "{}" });
    });
  }

  async function completeProcurementStep() {
    if (!selectedCase || !currentProcurementStep) return;
    if (!window.confirm(`确认完成采购步骤“${currentProcurementStep.title}”？`)) return;
    await runStepAction(async () => {
      if (procurementNoteDraft !== currentProcurementStep.note) {
        await api(`/api/cases/${selectedCase.id}/procurement-steps/${currentProcurementStep.id}`, {
          method: "PATCH",
          body: jsonBody({ note: procurementNoteDraft }),
        });
      }
      await api(`/api/cases/${selectedCase.id}/procurement-steps/${currentProcurementStep.id}/complete`, {
        method: "POST",
        body: "{}",
      });
    });
  }

  async function reopenProcurementStep(step: ProcurementStep) {
    if (!selectedCase) return;
    if (!window.confirm(`将采购步骤“${step.title}”退回修改？原办理记录和附件会保留；如后续流程已完成，也会重新打开后续主流程步骤。`)) return;
    await runStepAction(() => api(
      `/api/cases/${selectedCase.id}/procurement-steps/${step.id}/reopen`,
      { method: "POST", body: jsonBody({ confirm: true }) },
    ));
  }

  async function saveProcurementModes(modes: ProcurementMode[]) {
    setBusy(true);
    setError("");
    try {
      const result = await api<{ modes: ProcurementMode[]; sync: SyncStatus }>("/api/settings/procurement", {
        method: "PUT",
        body: jsonBody({ modes }),
      });
      setConfig((current) => current ? { ...current, procurementModes: result.modes } : current);
      setSync(result.sync);
      setSettingsPage(null);
    } catch (reason) {
      handleError(reason);
    } finally {
      setBusy(false);
    }
  }

  async function reviewStep(decision: "approved" | "returned") {
    if (!selectedCase || !activeStep) return;
    const comment = decision === "returned" ? window.prompt("请填写退回原因") : (window.prompt("确认意见（可留空）") ?? "");
    if (comment === null) return;
    await runStepAction(() => api(`/api/cases/${selectedCase.id}/steps/${activeStep.id}/review`, {
      method: "POST",
      body: jsonBody({ decision, comment }),
    }));
  }

  async function uploadFiles(event: ChangeEvent<HTMLInputElement>, procurementStepId?: string) {
    if (!selectedCase || !activeStep) return;
    const input = event.currentTarget;
    const files = Array.from(input.files ?? []);
    if (files.length === 0) return;
    input.value = "";
    const caseId = selectedCase.id;
    const stepId = activeStep.id;
    const targetId = procurementStepId ? `${caseId}:procurement:${procurementStepId}` : `${caseId}:step:${stepId}`;
    const uploadUrl = procurementStepId
      ? `/api/cases/${caseId}/steps/${stepId}/attachments?procurementStepId=${encodeURIComponent(procurementStepId)}`
      : `/api/cases/${caseId}/steps/${stepId}/attachments`;
    let uploadedCount = 0;
    const failures: string[] = [];

    setBusy(true);
    setError("");
    setUploadStatus({ targetId, message: "" });
    try {
      for (const [index, file] of files.entries()) {
        setUploadStatus({ targetId, message: `正在上传 ${index + 1}/${files.length}：${file.name}` });
        if (file.size > MAX_ATTACHMENT_SIZE_BYTES) {
          failures.push(`${file.name}：超过 100 MB`);
          continue;
        }
        const body = new FormData();
        body.set("file", file);
        try {
          await api(uploadUrl, { method: "POST", body });
          uploadedCount += 1;
        } catch (reason) {
          failures.push(`${file.name}：${reason instanceof Error ? reason.message : "上传失败"}`);
        }
      }
      if (uploadedCount > 0) {
        const refreshed = await api<CasesResponse>("/api/cases");
        setCases(refreshed.cases);
        setSync(refreshed.sync);
        const updatedCase = refreshed.cases.find((record) => record.id === caseId);
        if (updatedCase) {
          setSelectedCase((current) => current?.id === caseId ? updatedCase : current);
        }
      }
      setUploadStatus({ targetId, message: `上传完成：成功 ${uploadedCount} 个，失败 ${failures.length} 个` });
      if (failures.length > 0) {
        const shownFailures = failures.slice(0, 3).join("；");
        setError(`以下附件上传失败：${shownFailures}${failures.length > 3 ? `；另有 ${failures.length - 3} 个失败` : ""}`);
      }
    } catch (reason) {
      handleError(reason);
    } finally {
      setBusy(false);
    }
  }

  async function deleteAttachment(attachmentId: string, procurementStepId?: string) {
    if (!selectedCase || !activeStep) return;
    if (!window.confirm("确定删除此材料？如仍关联其他事项，删除将被拒绝。此操作会写入审计记录。")) return;
    const procurementQuery = procurementStepId ? `?procurementStepId=${encodeURIComponent(procurementStepId)}` : "";
    setBusy(true);
    setError("");
    try {
      const result = await api<{ cleanupError: string | null }>(
        `/api/cases/${selectedCase.id}/steps/${activeStep.id}/attachments/${attachmentId}${procurementQuery}`,
        { method: "DELETE", body: jsonBody({ confirm: true }) },
      );
      await refreshCases(selectedId);
      if (result.cleanupError) {
        setError(`材料记录已删除，但 OSS 附件未能清理：${result.cleanupError}`);
      }
    } catch (reason) {
      handleError(reason);
    } finally {
      setBusy(false);
    }
  }

  async function analyzeCaseAttachment(attachment: Attachment, procurementStepId?: string) {
    if (!selectedCase || !activeStep || !config?.aiEnabled) {
      setError("请先在 AI 设置中选择服务并填写 API Key");
      return;
    }
    const canAnalyze = isAiSupportedAttachment(attachment);
    if (!canAnalyze) {
      setError("该文件格式暂不支持 AI 解读");
      return;
    }
    if (!window.confirm("附件文本将发送给当前选择的 AI 服务进行分析。请确认已获授权，且材料符合单位的数据处理要求。")) return;
    await runStepAction(async () => {
      const procurementStep = procurementStepId
        ? activeStep.procurementSteps?.find((item) => item.id === procurementStepId)
        : null;
      const analysisStep = procurementStep ? { ...activeStep, title: procurementStep.title, guidance: procurementStep.guidance } : activeStep;
      const { analyzeAttachment } = await import("./ai");
      const result = await analyzeAttachment(attachment, analysisStep, config.aiPreferences);
      const procurementQuery = procurementStepId ? `?procurementStepId=${encodeURIComponent(procurementStepId)}` : "";
      await api(`/api/cases/${selectedCase.id}/steps/${activeStep.id}/attachments/${attachment.id}/analyze${procurementQuery}`, {
        method: "POST",
        body: jsonBody(result),
      });
    });
  }

  async function updateCaseTitle(record: CaseRecord, title: string) {
    setBusy(true);
    setError("");
    try {
      const result = await api<CaseResponse>(`/api/cases/${record.id}`, {
        method: "PATCH",
        body: jsonBody({ title }),
      });
      setCases((current) => [...current.map((item) => item.id === record.id ? result.case : item)]
        .sort((a, b) => Number(Boolean(a.isOnHold)) - Number(Boolean(b.isOnHold)) ||
          Number(Boolean(b.isImportant)) - Number(Boolean(a.isImportant)) ||
          b.updatedAt.localeCompare(a.updatedAt)));
      setSelectedCase((current) => current?.id === record.id ? result.case : current);
      setSync(result.sync);
      setRenameOpen(false);
      setRenameTarget(null);
      setCaseListNotice(`已修改事项名称：${result.case.title}`);
    } catch (reason) {
      handleError(reason);
      throw reason;
    } finally {
      setBusy(false);
    }
  }

  async function renameCase(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const record = renameTarget ?? selectedCase;
    if (!record) return;
    const form = new FormData(event.currentTarget);
    await updateCaseTitle(record, String(form.get("title") ?? ""));
  }

  async function updateRecordFlags(
    record: CaseRecord,
    patch: Pick<CaseRecord, "isImportant" | "isOnHold">,
  ) {
    setBusy(true);
    setError("");
    try {
      const result = await api<CaseResponse>(`/api/cases/${record.id}/flags`, {
        method: "PATCH",
        body: jsonBody(patch),
      });
      setCases((current) => [...current.map((item) => item.id === record.id ? result.case : item)]
        .sort((a, b) => Number(Boolean(a.isOnHold)) - Number(Boolean(b.isOnHold)) ||
          Number(Boolean(b.isImportant)) - Number(Boolean(a.isImportant)) ||
          b.updatedAt.localeCompare(a.updatedAt)));
      setSelectedCase((current) => current?.id === record.id ? result.case : current);
      setSync(result.sync);
      setCaseListNotice(`已更新“${result.case.title}”的置顶/置底状态`);
    } catch (reason) {
      handleError(reason);
    } finally {
      setBusy(false);
    }
  }

  async function updateCaseFlags(patch: Partial<Pick<CaseRecord, "isImportant" | "isOnHold">>) {
    if (!selectedCase) return;
    await updateRecordFlags(selectedCase, {
      isImportant: patch.isOnHold === true ? false : patch.isImportant ?? Boolean(selectedCase.isImportant),
      isOnHold: patch.isImportant === true ? false : patch.isOnHold ?? Boolean(selectedCase.isOnHold),
    });
  }

  async function deleteRecords(records: CaseRecord[]) {
    if (!records.length) return;
    setBusy(true);
    setError("");
    try {
      const result = records.length === 1
        ? await api<{ preservedAttachmentCount: number; cleanupErrors: string[]; sync: SyncStatus }>(`/api/cases/${records[0].id}`, {
            method: "DELETE",
          })
        : await api<{ deletedCount: number; preservedAttachmentCount: number; cleanupErrors: string[]; sync: SyncStatus }>("/api/cases/bulk", {
            method: "DELETE",
            body: jsonBody({ caseIds: records.map((record) => record.id) }),
          });
      const deletedIds = new Set(records.map((record) => record.id));
      setCases((current) => current.filter((record) => !deletedIds.has(record.id)));
      setNotes((current) => current.map((note) =>
        note.caseId && deletedIds.has(note.caseId)
          ? { ...note, caseId: null, updatedAt: new Date().toISOString() }
          : note,
      ));
      setSelectedCase((current) => current && deletedIds.has(current.id) ? null : current);
      setSelectedId((current) => current && deletedIds.has(current) ? null : current);
      setSelectedCaseIds((current) => current.filter((id) => !deletedIds.has(id)));
      setSync(result.sync);
      if (result.cleanupErrors.length) {
        setCaseListNotice(`已删除 ${records.length} 个事项，但有 ${result.cleanupErrors.length} 个附件未能清理，请检查 OSS。`);
      } else if (result.preservedAttachmentCount) {
        setCaseListNotice(`已删除 ${records.length} 个事项；${result.preservedAttachmentCount} 个仍被其他事项引用的附件已保留。`);
      } else {
        setCaseListNotice(`已删除 ${records.length} 个事项。`);
      }
    } catch (reason) {
      handleError(reason);
    } finally {
      setBusy(false);
    }
  }

  async function deleteCase() {
    if (!selectedCase || !window.confirm(`确定删除事项“${selectedCase.title}”？仍被其他事项引用的附件会保留在 OSS。`)) return;
    await deleteRecords([selectedCase]);
  }

  async function deleteSelectedCases() {
    const records = cases.filter((record) => selectedCaseIds.includes(record.id));
    if (!records.length || !window.confirm(`确定批量删除选中的 ${records.length} 个事项？此操作不可撤销；仍被其他事项引用的附件会保留。`)) return;
    await deleteRecords(records);
  }

  async function importCasesFromWorkbook(file: File) {
    let importedCount = 0;
    setBusy(true);
    setError("");
    setCaseListNotice("");
    try {
      const XLSX = await import("xlsx");
      const workbook = XLSX.read(await file.arrayBuffer(), { type: "array" });
      const sheetName = workbook.SheetNames[0];
      if (!sheetName) throw new Error("Excel 文件中没有工作表");
      const rows = XLSX.utils.sheet_to_json<unknown[]>(workbook.Sheets[sheetName], {
        header: 1,
        defval: "",
        blankrows: false,
      });
      const headers = rows[0]?.map((value) => String(value).trim()) ?? [];
      const titleColumn = headers.indexOf("标题");
      const projectColumn = headers.indexOf("项目名称/所在层级");
      const drafterColumn = headers.indexOf("起草人");
      if (titleColumn < 0 || projectColumn < 0 || drafterColumn < 0) {
        throw new Error("表格必须包含“标题”“项目名称/所在层级”“起草人”三列");
      }
      const readCell = (row: unknown[], column: number) => String(row[column] ?? "").trim();
      let skippedBlankTitles = 0;
      const importedCases = rows.slice(1).flatMap((row, index) => {
        const title = readCell(row, titleColumn);
        if (!title) {
          skippedBlankTitles += 1;
          return [];
        }
        if (title.length > 160) throw new Error(`Excel 第 ${index + 2} 行事项名称超过 160 个字符`);
        const project = readCell(row, projectColumn);
        const drafter = readCell(row, drafterColumn);
        const source = `项目名称/所在层级：${project || "未填写"}；起草人：${drafter || "未填写"}`;
        if (source.length > 2000) throw new Error(`Excel 第 ${index + 2} 行事项来源超过 2000 个字符`);
        return [{ title, source, description: "" }];
      });
      if (importedCases.length === 0) throw new Error("没有可导入的事项：标题列均为空");
      const existingTitles = new Set(cases.map((record) => record.title.trim()));
      const seenTitles = new Set<string>();
      const approvedCases: typeof importedCases = [];
      const approvedDuplicateTitles = new Set<string>();
      let skippedDuplicateTitles = 0;
      for (const item of importedCases) {
        const title = item.title.trim();
        const duplicate = existingTitles.has(title) || seenTitles.has(title);
        seenTitles.add(title);
        if (duplicate && !window.confirm(`数据库或本次导入中已有同名事项“${title}”。仍要新增这一条吗？`)) {
          skippedDuplicateTitles += 1;
          continue;
        }
        if (duplicate) approvedDuplicateTitles.add(title);
        approvedCases.push(item);
      }
      if (approvedCases.length === 0) {
        setCaseListNotice(`没有导入事项${skippedDuplicateTitles ? `；已跳过 ${skippedDuplicateTitles} 条同名事项` : ""}。`);
        return;
      }
      if (!window.confirm(`从“${file.name}”读取到 ${approvedCases.length} 条待导入事项${skippedBlankTitles ? `，另跳过 ${skippedBlankTitles} 行空标题` : ""}${skippedDuplicateTitles ? `、${skippedDuplicateTitles} 条未获确认的同名事项` : ""}。确认批量导入吗？`)) return;
      let latestSync: SyncStatus | null = null;
      let cancelledAfterDuplicateConflict = false;
      for (let start = 0; start < approvedCases.length; start += 100) {
        const batch = approvedCases.slice(start, start + 100);
        const batchTitles = [...new Set(batch.map((item) => item.title.trim()))];
        const approvedBatchDuplicateTitles = batchTitles.filter((title) => approvedDuplicateTitles.has(title));
        let result: { cases: CaseRecord[]; sync: SyncStatus };
        try {
          result = await api<{ cases: CaseRecord[]; sync: SyncStatus }>("/api/cases/bulk", {
            method: "POST",
            body: jsonBody({ cases: batch, allowDuplicateTitles: approvedBatchDuplicateTitles }),
          });
        } catch (reason) {
          if (!(reason instanceof ApiError) || reason.code !== "DUPLICATE_CASE_TITLE") throw reason;
          if (!window.confirm(`${reason.message}\n\n仍要导入这一批中的同名事项吗？`)) {
            cancelledAfterDuplicateConflict = true;
            break;
          }
          result = await api<{ cases: CaseRecord[]; sync: SyncStatus }>("/api/cases/bulk", {
            method: "POST",
            body: jsonBody({ cases: batch, allowDuplicateTitles: batchTitles }),
          });
        }
        importedCount += result.cases.length;
        latestSync = result.sync;
        setCases((current) => [...current, ...result.cases]
          .sort((a, b) => Number(Boolean(a.isOnHold)) - Number(Boolean(b.isOnHold)) ||
            Number(Boolean(b.isImportant)) - Number(Boolean(a.isImportant)) ||
            b.updatedAt.localeCompare(a.updatedAt)));
        setSync(result.sync);
      }
      if (!latestSync) return;
      setSelectedCaseIds([]);
      setCaseListNotice(`${cancelledAfterDuplicateConflict ? "已取消后续批次，" : ""}成功导入 ${importedCount} 条事项${skippedBlankTitles ? `；跳过 ${skippedBlankTitles} 行空标题` : ""}${skippedDuplicateTitles ? `；跳过 ${skippedDuplicateTitles} 条未获确认的同名事项` : ""}。`);
    } catch (reason) {
      if (importedCount > 0) setCaseListNotice(`导入过程中发生错误，已成功导入 ${importedCount} 条事项。`);
      handleError(reason);
    } finally {
      setBusy(false);
    }
  }

  async function saveAiSettings(preferences: AiPreferences) {
    setBusy(true);
    setError("");
    try {
      const result = await api<Pick<ConfigResponse, "aiPreferences" | "aiEnabled"> & { sync: SyncStatus }>("/api/settings/ai", {
        method: "PUT",
        body: jsonBody(preferences),
      });
      setConfig((current) => current ? {
        ...current,
        aiPreferences: result.aiPreferences,
        aiEnabled: result.aiEnabled,
      } : current);
      setSync(result.sync);
      setSettingsPage(null);
    } catch (reason) {
      handleError(reason);
    } finally {
      setBusy(false);
    }
  }

  async function reopenStep(step: Step) {
    if (!selectedCase || !window.confirm(`重新打开“${step.title}”并将其后续步骤退回待办？此操作会写入审计记录。`)) return;
    setSelectedStepId(step.id);
    await runStepAction(() => api(`/api/cases/${selectedCase.id}/steps/${step.id}/reopen`, {
      method: "POST",
      body: jsonBody({ confirm: true }),
    }));
  }

  async function retrySync() {
    setBusy(true);
    setError("");
    try {
      const result = await api<{ sync: SyncStatus }>("/api/sync/retry", { method: "POST", body: "{}" });
      setSync(result.sync);
      await refreshCases(selectedId);
    } catch (reason) {
      handleError(reason);
      try {
        const result = await api<CasesResponse>("/api/cases");
        setSync(result.sync);
        setCases(result.cases);
        if (selectedId) await refreshCases(selectedId);
      } catch {
        // The original sync error is already shown.
      }
    } finally {
      setBusy(false);
    }
  }

  async function addSelectedTextTodo(text: string) {
    const now = new Date();
    const dueDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    setBusy(true);
    setError("");
    try {
      const result = await api<{ todo: TemporaryTodo }>("/api/todos", {
        method: "POST",
        body: jsonBody({
          title: text,
          dueDate,
          assignee: config?.username ?? "待分配",
        }),
      });
      setTodos((current) => [...current, result.todo]);
      setSelectionMenu(null);
      window.getSelection()?.removeAllRanges();
    } catch (reason) {
      handleError(reason);
    } finally {
      setBusy(false);
    }
  }

  async function saveTodo(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const payload = {
      title: form.get("title"),
      dueDate: normalizeDueDate(form.get("dueDate")),
      assignee: form.get("assignee"),
      isCompleted: todoEditing?.isCompleted ?? false,
      repeat: form.get("repeat") || "none",
      calendarSync: form.get("calendarSync") === "on",
      location: {
        label: String(form.get("locationLabel") ?? "").trim(),
        lat: form.get("lat") ? Number(form.get("lat")) : null,
        lng: form.get("lng") ? Number(form.get("lng")) : null,
        radiusMeters: form.get("radiusMeters") ? Number(form.get("radiusMeters")) : 500,
      },
    };
    setBusy(true);
    setError("");
    try {
      let savedTodo: TemporaryTodo;
      let nextTodo: TemporaryTodo | null = null;
      if (todoEditing) {
        const result = await api<{ todo: TemporaryTodo; nextTodo: TemporaryTodo | null }>(`/api/todos/${todoEditing.id}`, { method: "PATCH", body: jsonBody(payload) });
        savedTodo = result.todo;
        nextTodo = result.nextTodo;
      } else {
        const result = await api<{ todo: TemporaryTodo }>("/api/todos", { method: "POST", body: jsonBody(payload) });
        savedTodo = result.todo;
      }
      setTodos((current) => [
        ...(nextTodo ? [nextTodo] : []),
        ...(todoEditing
          ? current.map((todo) => todo.id === todoEditing.id ? savedTodo : todo)
          : [...current, savedTodo]),
      ]);
      setTodoEditing(null);
      setTodoOpen(false);
    } catch (reason) {
      handleError(reason);
    } finally {
      setBusy(false);
    }
  }

  async function createNote(
    title: string,
    content: string,
    caseId: string | null,
    entryKind: "idea" | "reminder" = "idea",
  ): Promise<Note | null> {
    setBusy(true);
    setError("");
    try {
      const result = await api<{ note: Note; sync: SyncStatus }>("/api/notes", {
        method: "POST",
        body: jsonBody({ title, content, caseId, entryKind, format: "html" }),
      });
      setNotes((current) => [result.note, ...current]);
      setSync(result.sync);
      return result.note;
    } catch (reason) {
      handleError(reason);
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function createDailyTodo(
    title: string,
    entryKind: "todo" | "reminder",
    dueDate: string,
  ): Promise<TemporaryTodo | null> {
    const normalized = normalizeDueDate(dueDate);
    const finalDueDate = /^\d{4}-\d{2}-\d{2}$/.test(normalized) ? normalized : toDateKey();
    setBusy(true);
    setError("");
    try {
      const result = await api<{ todo: TemporaryTodo }>("/api/todos", {
        method: "POST",
        body: jsonBody({
          title,
          dueDate: finalDueDate,
          assignee: config?.username ?? "待分配",
          entryKind,
          listDate: finalDueDate,
        }),
      });
      setTodos((current) => [...current, result.todo]);
      return result.todo;
    } catch (reason) {
      handleError(reason);
      return null;
    } finally {
      setBusy(false);
    }
  }

  function convertNoteToTodo(note: Note) {
    const date = noteDateKey(note);
    setTodoEditing({
      id: "",
      title: note.title,
      dueDate: date,
      assignee: config?.username ?? "待分配",
      isCompleted: false,
      completedAt: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      listDate: date,
      entryKind: "todo",
      repeat: "none",
      location: null,
      calendarSync: false,
    });
    setTodoOpen(true);
  }

  function openNotebookWindow(noteId: string | null, caseId: string) {
    const noteWindow = window.open(getNotebookUrl(noteId, caseId), "_blank");
    if (!noteWindow) {
      setError("浏览器阻止了笔记窗口，请允许此页面打开弹出窗口后重试");
      return;
    }
    noteWindow.opener = null;
  }

  async function updateNote(note: Note, title: string, content: string, caseId: string | null): Promise<boolean> {
    setBusy(true);
    setError("");
    try {
      const result = await api<{ note: Note; sync: SyncStatus }>(`/api/notes/${note.id}`, {
        method: "PATCH",
        body: jsonBody({ title, content, caseId, format: "html" }),
      });
      setNotes((current) => [result.note, ...current.filter((item) => item.id !== note.id)]);
      setSync(result.sync);
      return true;
    } catch (reason) {
      handleError(reason);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function deleteNote(note: Note): Promise<boolean> {
    setBusy(true);
    setError("");
    try {
      const result = await api<{ sync: SyncStatus }>(`/api/notes/${note.id}`, { method: "DELETE" });
      setNotes((current) => current.filter((item) => item.id !== note.id));
      setSync(result.sync);
      return true;
    } catch (reason) {
      handleError(reason);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function toggleTodoCompleted(todo: TemporaryTodo) {
    setBusy(true);
    setError("");
    try {
      const result = await api<{ todo: TemporaryTodo; nextTodo: TemporaryTodo | null }>(`/api/todos/${todo.id}`, {
        method: "PATCH",
        body: jsonBody({
          title: todo.title,
          dueDate: todo.dueDate,
          assignee: todo.assignee,
          isCompleted: !todo.isCompleted,
          repeat: todo.repeat ?? "none",
          location: todo.location ?? null,
          calendarSync: Boolean(todo.calendarSync),
        }),
      });
      setTodos((current) => [
        ...(result.nextTodo ? [result.nextTodo] : []),
        ...current.map((item) => item.id === todo.id ? result.todo : item),
      ]);
    } catch (reason) {
      handleError(reason);
    } finally {
      setBusy(false);
    }
  }

  function printPendingTodos() {
    const pending = todos.filter((todo) => !todo.isCompleted)
      .sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.updatedAt.localeCompare(b.updatedAt));
    const printWindow = window.open("", "_blank");
    if (!printWindow) {
      setError("浏览器阻止了打印窗口，请允许此页面打开弹出窗口后重试");
      return;
    }
    printWindow.opener = null;
    const rows = pending.map((todo, index) => `
      <tr>
        <td>${index + 1}</td>
        <td>${escapeHtml(todo.title)}</td>
        <td>${escapeHtml(todo.dueDate)}</td>
        <td>${escapeHtml(todo.assignee)}</td>
        <td></td>
      </tr>`).join("");
    printWindow.document.open();
    printWindow.document.write(`<!doctype html>
      <html lang="zh-CN"><head><meta charset="utf-8"><title>未完成临时待办</title>
      <style>
        @page { size: A4; margin: 18mm; }
        body { color: #222; font: 14px "Microsoft YaHei", "SimSun", sans-serif; }
        h1 { margin: 0 0 8px; text-align: center; font-size: 22px; }
        p { margin: 0 0 18px; text-align: center; color: #555; }
        table { width: 100%; border-collapse: collapse; }
        th, td { padding: 9px 8px; border: 1px solid #888; text-align: left; }
        th { background: #f0f2ef; }
        td:first-child { width: 32px; text-align: center; }
        td:nth-child(3), td:nth-child(4), td:nth-child(5) { width: 18%; }
        @media print { tr { break-inside: avoid; } }
      </style></head><body>
      <h1>未完成临时待办</h1>
      <p>打印时间：${escapeHtml(formatTime(new Date().toISOString()))}　共 ${pending.length} 项</p>
      <table><thead><tr><th>序号</th><th>事件名称</th><th>截止日期</th><th>经办人</th><th>完成情况</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="5">暂无未完成待办</td></tr>'}</tbody></table>
      <script>window.onload = () => window.print();</script>
      </body></html>`);
    printWindow.document.close();
  }

  async function analyzeWholeCase() {
    if (!selectedCase || !config?.aiEnabled) {
      setError("请先在 AI 设置中选择服务并填写 API Key");
      return;
    }
    if (getCaseAttachments(selectedCase).length === 0) {
      setError("该事项还没有附件，暂不能生成综合解读");
      return;
    }
    if (!window.confirm("该操作会读取并将此事项全部附件文本发送至当前 AI 服务商进行综合解读。请确认已获授权，且材料符合单位的数据处理要求。")) return;
    setBusy(true);
    setError("");
    try {
      const { analyzeCaseAttachments } = await import("./ai");
      const analysis = await analyzeCaseAttachments(selectedCase, config.aiPreferences);
      const result = await api<CaseResponse>(`/api/cases/${selectedCase.id}/analysis`, {
        method: "PUT",
        body: jsonBody({ analysis }),
      });
      setSelectedCase(result.case);
      setCases((current) => current.map((record) => record.id === result.case.id ? result.case : record));
      setSync(result.sync);
    } catch (reason) {
      handleError(reason);
    } finally {
      setBusy(false);
    }
  }

  async function deleteTodo(todo: TemporaryTodo) {
    if (!window.confirm(`确定删除临时待办“${todo.title}”？`)) return;
    setBusy(true);
    setError("");
    try {
      await api(`/api/todos/${todo.id}`, { method: "DELETE" });
      setTodos((current) => current.filter((item) => item.id !== todo.id));
    } catch (reason) {
      handleError(reason);
    } finally {
      setBusy(false);
    }
  }

  async function showAudit() {
    setBusy(true);
    setError("");
    try {
      const result = await api<{ audit: AuditEntry[] }>("/api/audit");
      setAudit(result.audit);
    } catch (reason) {
      handleError(reason);
    } finally {
      setBusy(false);
    }
  }

  async function searchGlobal(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const query = searchQuery.trim();
    if (!query) return;
    setSearching(true);
    setError("");
    try {
      const result = await api<{ total: number; results: SearchResult[] }>(`/api/search?q=${encodeURIComponent(query)}`);
      setSearchResults(result.results);
      setSearchOpen(true);
    } catch (reason) {
      handleError(reason);
    } finally {
      setSearching(false);
    }
  }

  function aiContext(): string {
    const noteLines = notes.slice(0, 60).map((note) =>
      `- [${note.listDate ?? noteDateKey(note)}] ${note.title}：${richTextToPlain(note.content).slice(0, 500)}`);
    const todoLines = todos.slice(0, 80).map((todo) =>
      `- ${todo.isCompleted ? "已完成" : "未完成"} ${todo.entryKind === "reminder" ? "提醒" : "待办"} ${todo.title}（截止 ${todo.dueDate}，经办 ${todo.assignee}）`);
    const caseLines = cases.slice(0, 40).map((record) => `- 事项 ${record.title}：${record.description.slice(0, 240)}`);
    const calendarLines = calendarEvents.slice(0, 40).map((event) => `- 日历 ${event.start} ${event.title}${event.location ? ` @${event.location}` : ""}`);
    return [...noteLines, ...todoLines, ...caseLines, ...calendarLines].join("\n");
  }

  async function sendChat(question: string) {
    const text = question.trim();
    if (!text || !config?.aiEnabled || chatBusy) return;
    setChatBusy(true);
    setError("");
    const history = chatMessages;
    const baseMessages = [...history, { role: "user" as const, content: text }];
    setChatMessages(baseMessages);
    setChatInput("");
    let answer = "";
    try {
      const todoMatch = /^(?:新建|添加|记)(?:一条)?待办[:：]?\s*(.+)$/.exec(text);
      const noteMatch = /^(?:新建|写)(?:一条)?笔记[:：]?\s*(.+)$/.exec(text);
      const searchMatch = /^搜索[:：]?\s*(.+)$/.exec(text);
      if (todoMatch) {
        const created = await createDailyTodo(todoMatch[1].trim(), "todo", today);
        answer = created ? `已把“${created.title}”加入今天清单。` : "创建待办失败。";
      } else if (noteMatch) {
        const value = noteMatch[1].trim();
        const created = await createNote(value.slice(0, 120), plainToRichText(value), null);
        answer = created ? `已写入今天笔记：“${created.title}”。` : "创建笔记失败。";
      } else if (searchMatch) {
        const query = searchMatch[1].trim();
        const result = await api<{ total: number; results: SearchResult[] }>(`/api/search?q=${encodeURIComponent(query)}`);
        setSearchResults(result.results);
        setSearchQuery(query);
        setSearchOpen(true);
        answer = `已搜索“${query}”，找到 ${result.total} 条结果。`;
      } else {
        const { chatWithAi } = await import("./ai");
        answer = await chatWithAi(text, aiContext(), history, config.aiPreferences);
      }
    } catch (reason) {
      handleError(reason);
      answer = "处理失败，请检查 AI 设置或稍后重试。";
    }
    const nextMessages = [...baseMessages, { role: "assistant" as const, content: answer }].slice(-100);
    setChatMessages(nextMessages);
    try {
      const saved = await api<{ sync: SyncStatus }>("/api/ai/chat", {
        method: "POST",
        body: jsonBody({ messages: nextMessages }),
      });
      setSync(saved.sync);
    } catch (reason) {
      handleError(reason);
    } finally {
      setChatBusy(false);
    }
  }

  async function clearChatHistory() {
    setChatBusy(true);
    try {
      const result = await api<{ sync: SyncStatus }>("/api/ai/chat", { method: "DELETE" });
      setChatMessages([]);
      setSync(result.sync);
    } catch (reason) {
      handleError(reason);
    } finally {
      setChatBusy(false);
    }
  }

  async function importCalendarFile(file: File) {
    const text = await file.text();
    const events = parseIcs(text, file.name);
    if (!events.length) throw new Error("未在文件中找到日历事件");
    const result = await api<{ events: CalendarEvent[]; sync: SyncStatus }>("/api/calendar/events", {
      method: "POST",
      body: jsonBody({ events, replace: true }),
    });
    setCalendarEvents(result.events);
    setSync(result.sync);
  }

  async function recognizeImage(file: File): Promise<string> {
    if (!config?.aiEnabled) throw new Error("请先在 AI 设置中启用图片文字识别");
    setOcrBusy(true);
    try {
      const { ocrImage } = await import("./ai");
      return await ocrImage(file, config.aiPreferences);
    } finally {
      setOcrBusy(false);
    }
  }

  async function recognizeLibraryImage(file: LibraryFile) {
    if (!/\.(png|jpe?g|webp|bmp|gif|avif)$/i.test(file.filename)) {
      throw new Error("请选择图片文件后再识别文字");
    }
    const url = await getAttachmentUrl(file.objectKey, { filename: file.filename });
    const response = await fetch(url);
    if (!response.ok) throw new Error("读取图片失败");
    const blob = await response.blob();
    const imageFile = new File([blob], file.filename, { type: blob.type || "image/png" });
    const text = await recognizeImage(imageFile);
    const result = await api<{ file: LibraryFile; sync: SyncStatus }>(`/api/library/${file.id}`, {
      method: "PATCH",
      body: jsonBody({ filename: file.filename, description: file.description, extractedText: text === "未识别到文字" ? "" : text }),
    });
    setLibraryFiles((current) => current.map((item) => item.id === file.id ? result.file : item));
    setSync(result.sync);
    return text;
  }

  async function openSearchResult(result: SearchResult) {
    if (result.libraryFileId) {
      const file = libraryFiles.find((item) => item.id === result.libraryFileId);
      setLibraryPage(true);
      setCaseListPage(false);
      setSearchOpen(false);
      if (file) await openAttachment(file);
      else handleError(new Error("搜索到的文件已不在文件库中，请刷新后重试"));
      return;
    }
    if (result.noteId) {
      setNotebookPage(true);
      setLibraryPage(false);
      setCaseListPage(false);
      window.history.replaceState(null, "", getNotebookUrl(result.noteId, ""));
    }
    if (result.dailyDate) {
      setNotebookPage(true);
      setLibraryPage(false);
      setCaseListPage(false);
    }
    if (result.noteId || result.dailyDate) {
      setSearchOpen(false);
      return;
    }
    if (!result.caseId) return;
    const record = cases.find((item) => item.id === result.caseId);
    if (!record) return;
    await selectCase(record);
    if (result.stepId) setSelectedStepId(result.stepId);
    setSearchOpen(false);
  }

  async function openAttachment(attachment: Pick<Attachment, "filename" | "contentType" | "objectKey">) {
    const previewContentType = getInlinePreviewContentType(attachment.filename, attachment.contentType);
    if (previewContentType?.startsWith("image/")) {
      try {
        const [url, downloadUrl] = await Promise.all([
          getAttachmentUrl(attachment.objectKey, { inline: true, filename: attachment.filename }),
          getAttachmentUrl(attachment.objectKey, { filename: attachment.filename }),
        ]);
        setImagePreviewError(false);
        setImagePreview({ filename: attachment.filename, url, downloadUrl });
      } catch (reason) {
        handleError(reason);
      }
      return;
    }
    const previewWindow = window.open("about:blank", "_blank");
    if (previewWindow) previewWindow.opener = null;
    try {
      const url = await getAttachmentUrl(
        attachment.objectKey,
        previewContentType
          ? { inline: true, filename: attachment.filename }
          : { filename: attachment.filename },
      );
      if (previewWindow) previewWindow.location.href = url;
    } catch (reason) {
      previewWindow?.close();
      handleError(reason);
    }
  }

  async function addLibraryFile(file: File, description: string) {
    setBusy(true);
    setError("");
    setLibraryNotice("");
    try {
      const body = new FormData();
      body.set("file", file);
      body.set("description", description);
      const result = await api<{ file: LibraryFile; reused: boolean; sync: SyncStatus }>("/api/library", {
        method: "POST",
        body,
      });
      setLibraryFiles((current) => [
        ...current.filter((item) => item.id !== result.file.id),
        result.file,
      ].sort((a, b) => a.filename.localeCompare(b.filename)));
      setSync(result.sync);
      setLibraryNotice(result.reused
        ? `“${result.file.filename}”内容已在文件库中，未重复添加。`
        : result.file.syncMessage === "已复用事项附件的文件内容"
          ? `已添加“${result.file.filename}”，并复用事项附件中的相同内容。`
          : `已添加“${result.file.filename}”。`);
    } catch (reason) {
      handleError(reason);
    } finally {
      setBusy(false);
    }
  }

  async function updateLibraryFile(file: LibraryFile, filename: string, description: string) {
    setBusy(true);
    setError("");
    try {
      const result = await api<{ file: LibraryFile; sync: SyncStatus }>(`/api/library/${file.id}`, {
        method: "PATCH",
        body: jsonBody({ filename, description }),
      });
      setLibraryFiles((current) => current.map((item) => item.id === file.id ? result.file : item)
        .sort((a, b) => a.filename.localeCompare(b.filename)));
      setSync(result.sync);
      setLibraryNotice(`已保存“${result.file.filename}”的信息。`);
    } catch (reason) {
      handleError(reason);
      throw reason;
    } finally {
      setBusy(false);
    }
  }

  async function deleteLibraryFile(file: LibraryFile) {
    if (!window.confirm(`确定从文件库删除“${file.filename}”吗？如事项附件仍引用相同文件内容，附件文件会保留。`)) return;
    setBusy(true);
    setError("");
    try {
      const result = await api<{
        preservedSharedContent: boolean;
        cleanupError?: string | null;
        cleanupErrors?: string[];
        sync: SyncStatus;
      }>(
        `/api/library/${file.id}`,
        { method: "DELETE" },
      );
      setLibraryFiles((current) => current.filter((item) => item.id !== file.id));
      setSync(result.sync);
      const cleanupError = result.cleanupError ?? result.cleanupErrors?.join("；") ?? "";
      setLibraryNotice(cleanupError
        ? `文件记录已删除，但文件清理失败：${cleanupError}`
        : result.preservedSharedContent
          ? `已删除“${file.filename}”的文件库记录；事项附件仍引用该内容，因此文件已保留。`
          : `已删除“${file.filename}”。`);
    } catch (reason) {
      handleError(reason);
    } finally {
      setBusy(false);
    }
  }

  function renderAttachmentList(attachments: Attachment[], procurementStepId?: string) {
    if (attachments.length === 0) return null;
    return (
      <div className="attachment-list">
        {attachments.map((attachment) => {
          const canAnalyze = isAiSupportedAttachment(attachment);
          const previewContentType = getInlinePreviewContentType(attachment.filename, attachment.contentType);
          const sizeLabel = attachment.size >= 1024 * 1024
            ? `${(attachment.size / (1024 * 1024)).toFixed(1)} MB`
            : `${(attachment.size / 1024).toFixed(0)} KB`;
          return (
            <article className="attachment-card" key={attachment.id}>
              <span className="file-icon">{attachment.contentType === "application/pdf" ? "PDF" : "文件"}</span>
              <div className="attachment-info">
                <button className="attachment-link" type="button" title={previewContentType ? "在线预览附件" : "下载附件"} onClick={() => void openAttachment(attachment)}>{attachment.filename}</button>
                <small>{previewContentType ? "可在线预览" : "需下载查看"} · {sizeLabel} · {attachment.syncMessage}</small>
              </div>
              <div className="attachment-actions">
                <button className="text-button" disabled={busy || !online || !config?.aiEnabled || !canAnalyze} title={!canAnalyze ? "AI 解读支持 PDF、TXT 和常用 Office 文档" : config?.aiEnabled ? "使用配置的 AI 解读附件" : "请先配置 AI 服务"} onClick={() => void analyzeCaseAttachment(attachment, procurementStepId)}>{canAnalyze ? attachment.analysis ? "重新解读" : "AI 解读" : "暂不可解读"}</button>
                <button className="icon-button danger-icon" aria-label="删除材料" disabled={busy || !online} onClick={() => void deleteAttachment(attachment.id, procurementStepId)}>×</button>
              </div>
              {attachment.analysis && (
                <AnalysisCard
                  analysis={attachment.analysis}
                  visible={!hiddenAnalysisIds.includes(attachment.id)}
                  onToggle={() => {
                    setHiddenAnalysisIds((current) => {
                      const next = current.includes(attachment.id)
                        ? current.filter((id) => id !== attachment.id)
                        : [...current, attachment.id];
                      localStorage.setItem("banshi-hidden-analysis", JSON.stringify(next));
                      return next;
                    });
                  }}
                />
              )}
            </article>
          );
        })}
      </div>
    );
  }

  if (loading) return <main className="loading-screen"><span className="spinner" />正在加载工作台…</main>;

  if (settingsPage && config) {
    return (
      <div className="app-shell">
        <header className="topbar">
          <div className="brand"><div className="brand-mark">事</div><div><strong>办事流程台账</strong><span>流程设置</span></div></div>
          <div className="top-actions">
            <span className="user-chip">OSS 直连</span>
            <button className="secondary" onClick={() => setSettingsPage(null)}>返回事项台账</button>
          </div>
        </header>
        {settingsPage === "procurement" ? (
          <ProcurementSettings
            modes={config.procurementModes}
            busy={busy}
            online={online}
            onSave={(modes) => void saveProcurementModes(modes)}
            onCancel={() => setSettingsPage(null)}
          />
        ) : (
          <AiSettings
            initial={config.aiPreferences}
            busy={busy}
            onSave={saveAiSettings}
            onCancel={() => setSettingsPage(null)}
          />
        )}
        {error && <div className="settings-error" role="alert">{error}</div>}
      </div>
    );
  }

  const phaseProgress = selectedCase && config ? config.stages.map((stage) => {
    const stageSteps = selectedCase.steps.filter((step) => step.stageId === stage.id);
    return { ...stage, done: stageSteps.filter((step) => step.status === "completed").length, total: stageSteps.length };
  }) : [];

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">事</div>
          <div><strong>办事流程台账</strong><span>来源 · 办理 · 闭环</span></div>
        </div>
        <div className="global-search-wrap">
          <form className="global-search" role="search" onSubmit={(event) => void searchGlobal(event)}>
            <span aria-hidden="true">⌕</span>
            <input aria-label="全域搜索" placeholder="搜索事项、办理记录、材料和文件库…" value={searchQuery} onChange={(event) => { setSearchQuery(event.target.value); setSearchOpen(false); }} />
            <button disabled={searching || !searchQuery.trim()}>{searching ? "搜索中…" : "搜索"}</button>
          </form>
          {searchOpen && (
            <div className="search-results-panel">
              <div className="search-results-head"><strong>搜索结果</strong><span>{searchResults.length ? `显示 ${searchResults.length} 条` : "没有匹配内容"}</span><button type="button" onClick={() => setSearchOpen(false)}>关闭</button></div>
              {searchResults.map((result, index) => (
                <button className="search-result" key={`${result.caseId ?? result.libraryFileId}-${result.stepId}-${result.field}-${index}`} onClick={() => void openSearchResult(result)}>
                  <strong>{result.fileName ?? result.caseTitle}</strong>
                  <span>{result.libraryFileId ? `文件库 · ${result.field}` : `${result.stepTitle ? `${result.stepTitle} · ` : ""}${result.field}`}</span>
                  <small>{result.snippet}</small>
                </button>
              ))}
              {searchResults.length === 0 && <p className="search-empty">试试事项名称、办理记录、材料文本或文件库名称与说明中的关键词。</p>}
            </div>
          )}
        </div>
        <div className="top-actions">
          {!online && <span className="offline-pill">离线 · 仅可查看已打开页面</span>}
          <span className={`sync-pill ${sync.status}`}><i />{statusLabel(sync.status)}</span>
          {(sync.status === "failed" ||
            cases.some((record) => record.steps.some((step) => step.attachments.some((attachment) => attachment.syncStatus === "failed"))) ||
            libraryFiles.some((file) => file.syncStatus === "failed")) &&
            <button className="quiet-button" onClick={retrySync} disabled={busy}>重试同步</button>}
          {installPrompt && <button className="quiet-button" onClick={() => void installPrompt.prompt()}>安装应用</button>}
          <button className={`quiet-button ${caseListPage ? "active" : ""}`} onClick={() => { setCaseListPage((current) => !current); setLibraryPage(false); setNotebookPage(false); setCaseListNotice(""); }}>{caseListPage ? "返回办理页面" : "事项列表"}</button>
          <button className={`quiet-button ${libraryPage ? "active" : ""}`} onClick={() => { setLibraryPage((current) => !current); setCaseListPage(false); setNotebookPage(false); setLibraryNotice(""); }}>{libraryPage ? "返回办理页面" : "文件库"}</button>
          <button className={`quiet-button ${notebookPage ? "active" : ""}`} onClick={() => { setNotebookPage((current) => !current); setCaseListPage(false); setLibraryPage(false); }}>{notebookPage ? "返回工作台" : "每日清单"}</button>
          <button className="quiet-button" onClick={() => { setTodoEditing(null); setTodoOpen(true); }}>临时待办（{todos.filter((todo) => !todo.isCompleted).length}|{todos.filter((todo) => todo.isCompleted).length}）</button>
          <button className="quiet-button" onClick={() => setSettingsPage("procurement")}>采购路径设置</button>
          <button className="quiet-button" onClick={() => setSettingsPage("ai")}>AI 设置</button>
          <span className="user-chip">OSS 直连</span>
        </div>
      </header>

      <main className={notebookPage ? "workspace notebook-workspace" : "workspace"}>
        {!notebookPage && <aside className="sidebar">
          <div className="sidebar-head">
            <div><p className="eyebrow">工作事项</p><h2>事项台账</h2></div>
            <button aria-label="新建事项" className="icon-button" disabled={!online} onClick={() => setCreateOpen(true)}>＋</button>
          </div>
          <button className="new-case-button" disabled={!online} onClick={() => setCreateOpen(true)}>＋ 新建办事事项</button>
          {cases.length === 0 ? (
            <div className="empty-sidebar"><span>▤</span><strong>还没有事项</strong><p>创建第一条事项，按步骤记录办理过程。</p></div>
          ) : (
            <>
              <div className="case-filter-tabs" aria-label="事项状态筛选">
                {([
                  ["all", "全部"],
                  ["handling", "办理中"],
                  ["pending", "未办理"],
                  ["completed", "已完成"],
                  ["held", "搁置"],
                ] as const).map(([value, label]) => {
                  const count = value === "all" ? cases.length : cases.filter((record) => getCaseCategory(record) === value).length;
                  return <button key={value} className={caseFilter === value ? "active" : ""} onClick={() => setCaseFilter(value)}>{label}<span>{count}</span></button>;
                })}
              </div>
              <div className="case-list">
                {cases.filter((record) => caseFilter === "all" || getCaseCategory(record) === caseFilter).map((record) => {
                  const progress = getCaseProgress(record);
                  return (
                    <button key={record.id} className={`case-card ${record.id === selectedId ? "selected" : ""}`} onClick={() => void selectCase(record)}>
                      <span className="case-card-title">{record.title}</span>
                      <span className="case-card-source">{record.source}</span>
                      {(record.isImportant || record.isOnHold) && (
                        <span className="case-card-badges">
                          {record.isImportant && <span className="case-badge important">★ 重要</span>}
                          {record.isOnHold && <span className="case-badge on-hold">搁置</span>}
                        </span>
                      )}
                      <span className="case-progress"><span style={{ width: `${progress.percent}%` }} /></span>
                      <span className="case-card-foot"><span>{progress.done === progress.total ? "已闭环" : `已完成 ${progress.done}/${progress.total} 步`}</span><span>{progress.percent}%</span></span>
                    </button>
                  );
                })}
              </div>
            </>
          )}
          <button className="audit-link" onClick={() => void showAudit()}>查看操作审计记录 <span>↗</span></button>
        </aside>}

        <section className={notebookPage ? "main-panel notebook-main-panel" : "main-panel"}>
          {error && <div className="error-banner" role="alert"><span>{error}</span><button onClick={() => setError("")}>关闭</button></div>}
          {notebookPage ? (
            <NotebookPage
              notes={notes}
              todos={todos}
              lists={dailyLists}
              calendarEvents={calendarEvents}
              cases={cases}
              today={today}
              initialNoteId={notebookLaunch?.noteId ?? null}
              initialCaseId={notebookLaunch?.caseId ?? null}
              busy={busy}
              online={online}
              locationAlerts={locationAlerts}
              onCreate={createNote}
              onUpdate={updateNote}
              onDelete={deleteNote}
              onCreateTodo={createDailyTodo}
              onToggleTodo={toggleTodoCompleted}
              onDeleteTodo={deleteTodo}
              onEditTodo={(todo) => { setTodoEditing(todo); setTodoOpen(true); }}
              onConvertNote={convertNoteToTodo}
              onImportCalendar={importCalendarFile}
              onToggleLocationAlerts={() => {
                if (!locationAlerts && "Notification" in window && Notification.permission === "default") {
                  void Notification.requestPermission();
                }
                setLocationAlerts((current) => !current);
              }}
            />
          ) : libraryPage ? (
            <FileLibraryPage
              files={libraryFiles}
              busy={busy}
              online={online}
              notice={libraryNotice}
              onDismissNotice={() => setLibraryNotice("")}
              onAdd={(file, description) => void addLibraryFile(file, description)}
              onEdit={(file, filename, description) => updateLibraryFile(file, filename, description)}
              onDelete={(file) => void deleteLibraryFile(file)}
              onOpen={(file) => void openAttachment(file)}
              onOcr={(file) => recognizeLibraryImage(file)}
              ocrBusy={ocrBusy}
            />
          ) : caseListPage ? (
            <CaseListPage
              cases={cases}
              busy={busy}
              online={online}
              selectedCaseIds={selectedCaseIds}
              notice={caseListNotice}
              onDismissNotice={() => setCaseListNotice("")}
              onSelectionChange={setSelectedCaseIds}
              onDeleteSelected={() => void deleteSelectedCases()}
              onDelete={(record) => {
                if (window.confirm(`确定删除事项“${record.title}”？仍被其他事项引用的附件会保留。`)) {
                  void deleteRecords([record]);
                }
              }}
              onRename={(record, title) => updateCaseTitle(record, title)}
              onFlags={(record, patch) => void updateRecordFlags(record, patch)}
              onOpen={(record) => void selectCase(record)}
              onImport={(file) => void importCasesFromWorkbook(file)}
            />
          ) : !selectedCase ? (
            <div className="welcome-panel">
              <div className="welcome-art"><span>01</span><span>02</span><span>03</span><b>→</b></div>
              <p className="eyebrow">规范记录 · 按序推进 · 人工确认</p>
              <h1>让每一项办理<br />都有依据、有记录、有闭环。</h1>
              <p className="welcome-copy">创建事项后，依次完成来源登记、过程办理和最终闭环。系统会检查步骤顺序，并记录材料、人工确认与操作审计。</p>
              <button className="primary" disabled={!online} onClick={() => setCreateOpen(true)}>创建一项办事事项 <span>→</span></button>
              <div className="disclaimer-strip">AI 仅用于辅助整理材料，不作审批或权威合规结论。工作人员须独立核实并作出最终决定。</div>
            </div>
          ) : (
            <div className="case-workspace">
              <div className="case-heading">
                <div>
                  <div className="breadcrumb">事项台账 <span>/</span> {selectedCase.title}</div>
                  <h1>{selectedCase.title}</h1>
                  <p>{selectedCase.description || "暂无事项说明"}</p>
                </div>
                <div className="case-actions">
                  <div className="completion-badge">
                    <strong>{getCaseProgress(selectedCase).percent}%</strong>
                    <span>整体进度</span>
                  </div>
                  <div className="case-action-buttons">
                    <button className="secondary" onClick={() => openNotebookWindow(associatedNote?.id ?? null, selectedCase.id)}>{associatedNote ? "关联笔记" : "添加笔记"}</button>
                    <button className="secondary" onClick={() => setAuditChecklistOpen(true)}>生成送审清单</button>
                    <button className="secondary" disabled={busy || !online || !config?.aiEnabled || getCaseAttachments(selectedCase).length === 0} title={!config?.aiEnabled ? "请先配置 AI 服务" : getCaseAttachments(selectedCase).length === 0 ? "该事项暂无附件" : "综合解读此事项中的全部附件"} onClick={() => void analyzeWholeCase()}>{selectedCase.aiAnalysis ? "重新生成 AI 综合解读" : "AI 综合解读全部附件"}</button>
                    <button className="secondary" disabled={busy || !online} onClick={() => { setRenameTarget(selectedCase); setRenameOpen(true); }}>修改名称</button>
                    <button className="secondary" disabled={busy || !online} onClick={() => void updateCaseFlags({ isImportant: !selectedCase.isImportant })}>{selectedCase.isImportant ? "★ 已置顶" : "设为重要并置顶"}</button>
                    <button className="secondary" disabled={busy || !online} onClick={() => void updateCaseFlags({ isOnHold: !selectedCase.isOnHold })}>{selectedCase.isOnHold ? "恢复办理" : "设为搁置并置底"}</button>
                    <button className="danger-button" disabled={busy || !online} onClick={() => void deleteCase()}>删除事项</button>
                  </div>
                </div>
              </div>
              {(selectedCase.isImportant || selectedCase.isOnHold) && (
                <div className="case-status-badges">
                  {selectedCase.isImportant && <span className="case-badge important">★ 重要事项（列表置顶）</span>}
                  {selectedCase.isOnHold && <span className="case-badge on-hold">搁置事项（列表置底）</span>}
                </div>
              )}
              <div className="source-card"><span className="source-icon">↳</span><div><span>事项来源</span><strong>{selectedCase.source}</strong></div>{selectedHandlingPath && <span className="path-chip">路径：{selectedHandlingPath.title}</span>}<small>建档于 {formatTime(selectedCase.createdAt)}</small></div>
              {selectedCase.aiAnalysis && (
                <section className="case-ai-analysis">
                  <AnalysisCard
                    analysis={selectedCase.aiAnalysis}
                    visible={!hiddenCaseAnalysisIds.includes(selectedCase.id)}
                    onToggle={() => {
                      setHiddenCaseAnalysisIds((current) => {
                        const next = current.includes(selectedCase.id)
                          ? current.filter((id) => id !== selectedCase.id)
                          : [...current, selectedCase.id];
                        localStorage.setItem("banshi-hidden-case-analysis", JSON.stringify(next));
                        return next;
                      });
                    }}
                  />
                </section>
              )}

              <div className="stage-overview">
                {phaseProgress.map((stage, index) => (
                  <div key={stage.id} className={`stage-progress ${stage.done === stage.total ? "complete" : stage.done ? "active" : ""}`}>
                    <span className="stage-number">{stage.done === stage.total ? "✓" : `0${index + 1}`}</span>
                    <span className="stage-name">{stage.title}</span>
                    <span className="stage-count">{stage.done}/{stage.total}</span>
                    {index < phaseProgress.length - 1 && <span className="stage-line" />}
                  </div>
                ))}
              </div>

              <div className="work-columns">
                <section className="steps-panel">
                  <div className="section-title"><div><p className="eyebrow">办理路径</p><h2>步骤清单</h2></div><span>{getCaseProgress(selectedCase).done} / {getCaseProgress(selectedCase).total} 已完成</span></div>
                  {phaseProgress.map((stage) => (
                    <div className="step-stage" key={stage.id}>
                      <h3>{stage.title}<span>{stage.done === stage.total ? "已完成" : `${stage.done}/${stage.total}`}</span></h3>
                      {selectedCase.steps.filter((step) => step.stageId === stage.id).map((step, index) => {
                        const isCurrent = currentStep?.id === step.id;
                        const isActive = activeStep?.id === step.id;
                        return (
                          <button key={step.id} className={`step-row ${isActive ? "active" : ""} ${step.status === "completed" ? "done" : ""} ${!isCurrent && step.status !== "completed" ? "locked" : ""}`} onClick={() => setSelectedStepId(step.id)}>
                            <span className="step-mark">{step.status === "completed" ? "✓" : `${index + 1}`}</span>
                            <span className="step-copy"><strong>{step.title}</strong><small>{step.status === "completed" ? `由 ${step.completedBy} 完成` : isCurrent ? "当前待办" : "等待前序步骤完成"}</small></span>
                            {isCurrent && <span className="current-dot" />}
                          </button>
                        );
                      })}
                    </div>
                  ))}
                </section>

                <section className="detail-panel">
                  {activeStep ? (
                    <>
                      <div className="detail-head">
                        <div><p className="eyebrow">{activeStep.stageTitle} · {activeStep.status === "completed" ? "已完成" : "当前步骤"}</p><h2>{activeStep.title}</h2></div>
                        {activeStep.status === "completed" && <span className="completed-label">✓ 已完成</span>}
                      </div>
                      <div className="guidance-box"><span>办理提示</span><p>{activeStep.guidance}</p></div>
                      {activeStep.id === "process-assign" && activeStep.status !== "completed" && (
                        <div className="path-selector">
                          <label className="field-label" htmlFor="handling-path">办理路径 <span>必选，采购路径确定后将按配置逐步办理</span></label>
                          <select id="handling-path" value={pathDraft} disabled={busy || !online} onChange={(event) => setPathDraft(event.target.value)}>
                            <option value="">请选择办理路径</option>
                            {config?.handlingPaths.map((path) => (
                              <option key={path.id} value={path.id}>{path.title}{path.procurement ? "（采购模式）" : ""}</option>
                            ))}
                          </select>
                          {selectedHandlingPath?.procurement && <p className="path-hint">已选择采购模式；进入“开展办理并记录依据”后，系统将严格按该模式配置的步骤逐项记录。</p>}
                        </div>
                      )}
                      {activeStep.id === "process-handle" && selectedHandlingPath?.procurement && (
                        <section className="procurement-flow">
                          <div className="procurement-flow-head">
                            <div><p className="eyebrow">采购模式 · {selectedHandlingPath.title}</p><h3>采购办理步骤</h3></div>
                            <span>{activeStep.procurementSteps?.filter((step) => step.status === "completed").length ?? 0} / {activeStep.procurementSteps?.length ?? 0} 已完成</span>
                          </div>
                          <p className="procurement-warning">按当前已保存的步骤顺序办理；每步必须填写记录并完成后才能进入下一步。示例步骤不代表法定或单位正式流程，请在“采购路径设置”中按本单位制度调整。</p>
                          <ol className="procurement-step-list">
                            {(activeStep.procurementSteps ?? []).map((step, index) => (
                              <li key={step.id} className={step.status === "completed" ? "done" : step.id === currentProcurementStep?.id && currentStep?.id === activeStep.id ? "current" : ""}>
                                <span className="procurement-step-mark">{step.status === "completed" ? "✓" : index + 1}</span>
                                <div className="procurement-step-body">
                                  <div className="procurement-step-title">
                                    <div><strong>{step.title}</strong><small>{step.status === "completed" ? `由 ${step.completedBy} 完成 · ${formatTime(step.completedAt)}` : step.guidance}</small></div>
                                    {step.status === "completed" && <button className="text-button procurement-reopen-button" disabled={busy || !online} onClick={() => void reopenProcurementStep(step)}>退回修改</button>}
                                  </div>
                                  <div className="materials-head"><div><h3>本步骤相关附件</h3><span>可多选并自动上传；单个文件最大 100 MB</span></div><span>{step.attachments?.length ?? 0} 份</span></div>
                                  <div className="upload-row">
                                    <input
                                      type="file"
                                      accept={ATTACHMENT_ACCEPT}
                                      multiple
                                      disabled={busy || !online || currentStep?.id !== activeStep.id || activeStep.status === "completed"}
                                      onChange={(event) => void uploadFiles(event, step.id)}
                                    />
                                  </div>
                                  {uploadStatus?.targetId === `${selectedCase?.id}:procurement:${step.id}` && uploadStatus.message && <p className="hint-text upload-status" role="status">{uploadStatus.message}</p>}
                                  {renderAttachmentList(step.attachments ?? [], step.id)}
                                </div>
                              </li>
                            ))}
                          </ol>
                          {currentStep?.id === activeStep.id && currentProcurementStep && (
                            <div className="procurement-record">
                              <label className="field-label" htmlFor="procurement-note">本采购步骤记录 <span>必填后方可推进</span></label>
                              <textarea id="procurement-note" rows={4} maxLength={10000} disabled={busy || !online} value={procurementNoteDraft} onChange={(event) => setProcurementNoteDraft(event.target.value)} placeholder="记录本步骤实际办理情况、依据及待核实事项…" />
                              {autoSaveStatus && <p className="hint-text" role="status">{autoSaveStatus}</p>}
                              <div className="procurement-actions">
                                <button className="primary" disabled={busy || !online || !procurementNoteDraft.trim()} onClick={() => void completeProcurementStep()}>完成本步并进入下一步 →</button>
                              </div>
                            </div>
                          )}
                          {activeStep.procurementSteps?.length && !currentProcurementStep && <div className="procurement-all-done">✓ 本采购模式的配置步骤已全部完成</div>}
                        </section>
                      )}
                      {activeStep.status === "completed" ? (
                        <>
                          {activeStep.note && <div className="saved-note"><span>办理记录</span><p>{activeStep.note}</p></div>}
                          <div className="completed-meta">完成时间 {formatTime(activeStep.completedAt)} · 办理人 {activeStep.completedBy}</div>
                          <button className="text-button reopen-button" disabled={busy || !online} onClick={() => void reopenStep(activeStep)}>重新打开此步骤及后续步骤</button>
                        </>
                      ) : (
                        <>
                          <label className="field-label" htmlFor="step-note">办理记录 <span>必填后方可完成此步</span></label>
                          <textarea id="step-note" rows={5} value={noteDraft} maxLength={10000} disabled={!online} onChange={(event) => setNoteDraft(event.target.value)} placeholder="记录实际办理情况、依据及需要跟进的问题…" />
                          <div className="textarea-foot"><span>请准确记录事实，敏感信息按单位要求处理。</span><span>{noteDraft.length}/10000</span></div>
                          {autoSaveStatus && <p className="hint-text" role="status">{autoSaveStatus}</p>}

                          <div className="materials-head"><div><h3>办理依据材料</h3><span>支持多选并自动上传；Office、PDF、文档及压缩文件，单个文件最大 100 MB</span></div><span>{activeStep.attachments.length} 份</span></div>
                          <div className="upload-row">
                            <input name="file" type="file" accept={ATTACHMENT_ACCEPT} multiple disabled={busy || !online} onChange={(event) => void uploadFiles(event)} />
                          </div>
                          {uploadStatus?.targetId === `${selectedCase.id}:step:${activeStep.id}` && uploadStatus.message && <p className="hint-text upload-status" role="status">{uploadStatus.message}</p>}
                          {!online && <p className="hint-text">离线时不支持上传或编辑；恢复网络后请重新操作。</p>}
                          {renderAttachmentList(activeStep.attachments)}
                          {activeStep.requiresReview && (
                            <div className="review-box">
                              <div><strong>最终人工确认</strong><p>AI 不会自动确认闭环。请由工作人员核对过程记录与材料。</p></div>
                              {activeStep.humanReview && <span className={`review-status ${activeStep.humanReview.decision}`}>{activeStep.humanReview.decision === "approved" ? "已确认" : "已退回"} · {activeStep.humanReview.reviewer}</span>}
                              <div className="review-actions">
                                <button className="secondary" disabled={busy || !online} onClick={() => void reviewStep("returned")}>退回补充</button>
                                <button className="secondary" disabled={busy || !online} onClick={() => void reviewStep("approved")}>人工确认通过</button>
                              </div>
                              {activeStep.humanReview?.comment && <small className="review-comment">确认意见：{activeStep.humanReview.comment}</small>}
                            </div>
                          )}
                          <div className="step-actions">
                            <button className="primary" disabled={busy || !online || !noteDraft.trim() || (activeStep.id === "process-assign" && !pathDraft) || (activeStep.id === "process-handle" && selectedHandlingPath?.procurement && Boolean(activeStep.procurementSteps?.some((step) => step.status !== "completed"))) || (activeStep.requiresReview && activeStep.humanReview?.decision !== "approved")} onClick={() => void completeStep()}>
                              {busy ? "处理中…" : "完成此步并继续"} <span>→</span>
                            </button>
                          </div>
                        </>
                      )}
                    </>
                  ) : (
                    <div className="all-done"><span>✓</span><h2>事项已完成闭环</h2><p>所有步骤均已完成。请按单位要求归档和保存原始材料。</p></div>
                  )}
                  <div className="ai-notice"><span>AI 辅助说明</span>{config?.aiEnabled ? "AI 结果仅供参考，工作人员必须核验原始材料和事实；解读会将附件文本发送至已选服务商。" : "请在“AI 设置”中选择阿里云或腾讯混元并配置 API Key 后解读附件。"}</div>
                </section>
              </div>
              <div className="storage-note"><strong>数据与存储</strong><span>事项数据和附件直接读写 OSS；每次打开时从 OSS 加载最新事项。此静态页面不提供账号认证及多人并发写入保障。</span></div>
            </div>
          )}
        </section>
      </main>

      {imagePreview && (
        <div className="modal-backdrop image-preview-backdrop" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setImagePreview(null);
        }}>
          <section className="modal-card image-preview-modal" role="dialog" aria-modal="true" aria-label={`图片预览：${imagePreview.filename}`}>
            <button type="button" className="modal-close" aria-label="关闭预览" onClick={() => setImagePreview(null)}>×</button>
            <h2>{imagePreview.filename}</h2>
            <div className="image-preview-frame">
              {imagePreviewError
                ? <p className="muted">此图片无法由当前浏览器预览，可下载原文件查看。</p>
                : <img src={imagePreview.url} alt={imagePreview.filename} onError={() => setImagePreviewError(true)} />}
            </div>
            <div className="image-preview-actions">
              <a className="secondary" href={imagePreview.downloadUrl} target="_blank" rel="noreferrer">下载原文件</a>
            </div>
          </section>
        </div>
      )}

      {createOpen && <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setCreateOpen(false); }}>
        <form className="modal-card" onSubmit={(event) => void createCase(event)}>
          <button type="button" className="modal-close" aria-label="关闭" onClick={() => setCreateOpen(false)}>×</button>
          <p className="eyebrow">新建台账</p><h2>登记办事事项</h2><p className="muted">建档后将按固定顺序生成事项来源、办理流程和最终闭环步骤。</p>
          <label>事项名称 <span className="required">*</span><input name="title" required maxLength={160} placeholder="例如：某项业务办理事项" /></label>
          <label>事项来源 <span className="required">*</span><textarea name="source" required maxLength={2000} rows={3} placeholder="记录来文、交办、申请或其他来源；避免填写不必要的敏感信息。" /></label>
          <label>事项说明<input name="description" maxLength={5000} placeholder="可选" /></label>
          {error && <p className="error-text">{error}</p>}
          <div className="modal-actions"><button type="button" className="secondary" onClick={() => setCreateOpen(false)}>取消</button><button className="primary" disabled={busy || !online}>{busy ? "正在创建…" : "创建事项"}</button></div>
        </form>
      </div>}

      {renameOpen && (renameTarget ?? selectedCase) && <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) { setRenameOpen(false); setRenameTarget(null); } }}>
        <form className="modal-card" onSubmit={(event) => void renameCase(event)}>
          <button type="button" className="modal-close" aria-label="关闭" onClick={() => { setRenameOpen(false); setRenameTarget(null); }}>×</button>
          <p className="eyebrow">事项管理</p><h2>修改事项名称</h2>
          <label>事项名称 <span className="required">*</span><input name="title" required maxLength={160} defaultValue={(renameTarget ?? selectedCase)?.title ?? ""} /></label>
          {error && <p className="error-text">{error}</p>}
          <div className="modal-actions"><button type="button" className="secondary" onClick={() => { setRenameOpen(false); setRenameTarget(null); }}>取消</button><button className="primary" disabled={busy || !online}>{busy ? "正在保存…" : "保存名称"}</button></div>
        </form>
      </div>}

      {audit.length > 0 && <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setAudit([]); }}>
        <section className="modal-card audit-modal"><button className="modal-close" aria-label="关闭" onClick={() => setAudit([])}>×</button><p className="eyebrow">追踪与留痕</p><h2>最近操作记录</h2>
          <div className="audit-list">{audit.map((entry) => <article key={entry.id}><span className="audit-dot" /><div><strong>{entry.action.replaceAll("_", " ")}</strong><small>{entry.actor} · {formatTime(entry.at)}</small></div></article>)}</div>
          <p className="privacy-note">审计记录保存在 OSS 业务 JSON 中；此 MVP 不提供独立防篡改审计存储。</p>
        </section>
      </div>}
      {todoOpen && <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setTodoOpen(false); }}>
        <section className="modal-card todo-modal">
          <button type="button" className="modal-close" aria-label="关闭" onClick={() => setTodoOpen(false)}>×</button>
          <p className="eyebrow">临时待办</p><h2>待办提醒</h2>
          <div className="todo-print-action">
            <span>一键打印全部未完成待办，按截止日期排序</span>
            <button type="button" className="secondary" onClick={printPendingTodos}>打印未完成待办</button>
          </div>
          <form key={todoEditing?.id ?? "new"} className="todo-form" onSubmit={(event) => void saveTodo(event)}>
            <label>事件名称 <span className="required">*</span><input name="title" required maxLength={160} defaultValue={todoEditing?.title ?? ""} /></label>
            <div className="todo-form-row">
              <label>截止日期 <span className="required">*</span><input name="dueDate" type="date" required defaultValue={todoEditing?.dueDate ?? today} /></label>
              <label>经办人 <span className="required">*</span><input name="assignee" required maxLength={80} defaultValue={todoEditing?.assignee ?? ""} /></label>
            </div>
            <div className="todo-form-row">
              <label>重复规则
                <select name="repeat" defaultValue={todoEditing?.repeat ?? "none"}>
                  <option value="none">不重复</option>
                  <option value="daily">每天</option>
                  <option value="weekly">每周</option>
                  <option value="monthly">每月</option>
                </select>
              </label>
              <label className="todo-check"><input name="calendarSync" type="checkbox" defaultChecked={Boolean(todoEditing?.calendarSync)} /> 同步到日历汇总</label>
            </div>
            <div className="todo-form-row">
              <label>位置名称<input name="locationLabel" maxLength={160} defaultValue={todoEditing?.location?.label ?? ""} placeholder="例如：单位大门" /></label>
              <label>半径（米）<input name="radiusMeters" type="number" min={100} max={10000} step={100} defaultValue={todoEditing?.location?.radiusMeters ?? 500} /></label>
            </div>
            <div className="todo-form-row">
              <label>纬度<input name="lat" type="number" step="any" defaultValue={todoEditing?.location?.lat ?? ""} placeholder="可选" /></label>
              <label>经度<input name="lng" type="number" step="any" defaultValue={todoEditing?.location?.lng ?? ""} placeholder="可选" /></label>
            </div>
            <div className="modal-actions">
              <button type="button" className="secondary" onClick={() => { setTodoEditing(null); }}>清空</button>
              <button className="primary" disabled={busy}>{busy ? "正在保存…" : todoEditing ? "保存修改" : "新增待办"}</button>
            </div>
          </form>
          <div className="todo-filter-tabs" aria-label="临时待办状态分类">
            <button type="button" className={todoFilter === "pending" ? "active" : ""} onClick={() => setTodoFilter("pending")}>
              未完成 <span>{todos.filter((todo) => !todo.isCompleted).length}</span>
            </button>
            <button type="button" className={todoFilter === "completed" ? "active" : ""} onClick={() => setTodoFilter("completed")}>
              已完成 <span>{todos.filter((todo) => todo.isCompleted).length}</span>
            </button>
          </div>
          <div className="todo-list">
            {[...todos]
              .filter((todo) => todoFilter === "completed" ? todo.isCompleted : !todo.isCompleted)
              .sort((a, b) => a.dueDate.localeCompare(b.dueDate) ||
                b.updatedAt.localeCompare(a.updatedAt))
              .map((todo) => (
              <article key={todo.id} className={todo.isCompleted ? "completed" : ""}>
                <div><strong>{todo.title}</strong><span>截止 {todo.dueDate} · 经办人 {todo.assignee}{todo.repeat && todo.repeat !== "none" ? ` · 重复${todo.repeat === "daily" ? "每天" : todo.repeat === "weekly" ? "每周" : "每月"}` : ""}{todo.location?.label ? ` · 到达${todo.location.label}` : ""}</span></div>
                <div>
                  <button className="text-button" onClick={() => setTodoEditing(todo)}>修改</button>
                  <button className="text-button" onClick={() => void toggleTodoCompleted(todo)}>{todo.isCompleted ? "恢复未完成" : "标记完成"}</button>
                  <button className="text-button danger-text" onClick={() => void deleteTodo(todo)}>删除</button>
                </div>
              </article>
            ))}
            {todos.filter((todo) => todoFilter === "completed" ? todo.isCompleted : !todo.isCompleted).length === 0 &&
              <p className="todo-empty">{todoFilter === "completed" ? "暂无已完成待办" : "暂无未完成待办"}</p>}
          </div>
        </section>
      </div>}
      {todoReminderOpen && <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setTodoReminderOpen(false); }}>
        <section className="modal-card todo-reminder">
          <button type="button" className="modal-close" aria-label="关闭" onClick={() => setTodoReminderOpen(false)}>×</button>
          <p className="eyebrow">临时待办提醒</p><h2>以下事项即将到期</h2>
          <div className="todo-reminder-list">
            {todos.filter((todo) => {
              if (todo.isCompleted) return false;
              const remaining = Math.ceil((new Date(`${todo.dueDate}T23:59:59`).getTime() - Date.now()) / 86400000);
              return remaining >= 0 && remaining <= 3;
            }).map((todo) => <article key={todo.id}><strong>{todo.title}</strong><span>截止日期：{todo.dueDate}</span><span>经办人：{todo.assignee}</span></article>)}
          </div>
          <div className="modal-actions"><button className="primary" onClick={() => setTodoReminderOpen(false)}>知道了</button></div>
        </section>
      </div>}
      {selectionMenu && (
        <button
          type="button"
          className="selection-todo-button"
          style={{ left: selectionMenu.x, top: selectionMenu.y }}
          disabled={busy}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => void addSelectedTextTodo(selectionMenu.text)}
        >
          ＋ 加为临时待办
        </button>
      )}
      {auditChecklistOpen && selectedCase && (
        <AuditChecklist
          record={selectedCase}
          handlingPathTitle={config?.handlingPaths.find((path) => path.id === selectedCase.handlingPath)?.title ?? "未选择"}
          onClose={() => setAuditChecklistOpen(false)}
        />
      )}
      <button type="button" className="ai-chat-fab" disabled={!config?.aiEnabled} onClick={() => setChatOpen((current) => !current)}>{chatOpen ? "关闭助手" : "AI 助手"}</button>
      {chatOpen && (
        <section className="ai-chat-panel">
          <header>
            <strong>AI 助手</strong>
            <span>可询问笔记、待办与事项</span>
            {chatMessages.length > 0 && <button type="button" className="text-button" disabled={chatBusy} onClick={() => void clearChatHistory()}>清空</button>}
          </header>
          <div className="ai-chat-log">
            {chatMessages.length === 0 && <p className="hint-text">例如：上周记了哪些待办？还有哪些提醒没有完成？</p>}
            {chatMessages.map((message, index) => <article key={index} className={message.role}><strong>{message.role === "user" ? "我" : "助手"}</strong><p>{message.content}</p></article>)}
          </div>
          <form onSubmit={(event) => { event.preventDefault(); void sendChat(chatInput); }}>
            <input aria-label="向 AI 提问" value={chatInput} onChange={(event) => setChatInput(event.target.value)} placeholder="询问已写内容或让助手给出操作建议…" disabled={!config?.aiEnabled || chatBusy} />
            <button className="primary" disabled={!config?.aiEnabled || chatBusy || !chatInput.trim()}>{chatBusy ? "思考中…" : "发送"}</button>
          </form>
          {!config?.aiEnabled && <p className="hint-text">请先在 AI 设置中填写 API Key。</p>}
        </section>
      )}
    </div>
  );
}

function NotebookPage({
  notes,
  todos,
  lists,
  calendarEvents,
  cases,
  today,
  initialNoteId,
  initialCaseId,
  busy,
  online,
  locationAlerts,
  onCreate,
  onUpdate,
  onDelete,
  onCreateTodo,
  onToggleTodo,
  onDeleteTodo,
  onEditTodo,
  onConvertNote,
  onImportCalendar,
  onToggleLocationAlerts,
}: {
  notes: Note[];
  todos: TemporaryTodo[];
  lists: DailyList[];
  calendarEvents: CalendarEvent[];
  cases: CaseRecord[];
  today: string;
  initialNoteId: string | null;
  initialCaseId: string | null;
  busy: boolean;
  online: boolean;
  locationAlerts: boolean;
  onCreate: (title: string, content: string, caseId: string | null, entryKind?: "idea" | "reminder") => Promise<Note | null>;
  onUpdate: (note: Note, title: string, content: string, caseId: string | null) => Promise<boolean>;
  onDelete: (note: Note) => Promise<boolean>;
  onCreateTodo: (title: string, entryKind: "todo" | "reminder", dueDate: string) => Promise<TemporaryTodo | null>;
  onToggleTodo: (todo: TemporaryTodo) => void;
  onDeleteTodo: (todo: TemporaryTodo) => void;
  onEditTodo: (todo: TemporaryTodo) => void;
  onConvertNote: (note: Note) => void;
  onImportCalendar: (file: File) => Promise<void>;
  onToggleLocationAlerts: () => void;
}) {
  const initialNote = initialNoteId
    ? notes.find((note) => note.id === initialNoteId) ?? null
    : initialCaseId ? null : notes.find((note) => noteDateKey(note) === today) ?? notes[0] ?? null;
  const [selectedDate, setSelectedDate] = useState(() => initialNote ? noteDateKey(initialNote) : today);
  const [selectedId, setSelectedId] = useState<string | null>(() => initialNote?.id ?? null);
  const [titleDraft, setTitleDraft] = useState(() => initialNote?.title ?? "");
  const [contentDraft, setContentDraft] = useState(() => initialNote?.content ?? "");
  const [formatDraft, setFormatDraft] = useState<"plain" | "html">(() => initialNote?.format ?? "plain");
  const [caseIdDraft, setCaseIdDraft] = useState(() => initialNote?.caseId ?? initialCaseId ?? "");
  const [query, setQuery] = useState("");
  const [notice, setNotice] = useState("");
  const [saveRetry, setSaveRetry] = useState(0);
  const [captureKind, setCaptureKind] = useState<DailyEntryKind>("idea");
  const [captureText, setCaptureText] = useState("");
  const editorRef = useRef<HTMLDivElement | null>(null);
  const lastAttemptedDraft = useRef<string | null>(null);
  const selectedNote = notes.find((note) => note.id === selectedId) ?? null;
  const isDirty = selectedNote
    ? titleDraft !== selectedNote.title || contentDraft !== selectedNote.content ||
      formatDraft !== (selectedNote.format ?? "plain") || caseIdDraft !== (selectedNote.caseId ?? "")
    : Boolean(titleDraft || contentDraft || caseIdDraft);
  const draftSignature = JSON.stringify([selectedId, titleDraft, contentDraft, formatDraft, caseIdDraft]);
  const caseTitles = new Map(cases.map((record) => [record.id, record.title]));
  const dates = [...new Set([
    today,
    ...lists.map((list) => list.date),
    ...notes.map(noteDateKey),
    ...todos.map((todo) => todo.listDate ?? today),
    ...calendarEvents.map((event) => event.start.slice(0, 10)),
  ])].sort((a, b) => b.localeCompare(a));
  const term = query.trim().toLocaleLowerCase();
  const dayNotes = notes.filter((note) => noteDateKey(note) === selectedDate);
  const dayTodos = todos.filter((todo) => (todo.listDate ?? today) === selectedDate);
  const filteredNotes = dayNotes.filter((note) =>
    `${note.title}\n${richTextToPlain(note.content)}\n${caseTitles.get(note.caseId ?? "") ?? ""}`
      .toLocaleLowerCase().includes(term),
  );
  const filteredTodos = dayTodos.filter((todo) =>
    `${todo.title}\n${todo.assignee}`.toLocaleLowerCase().includes(term),
  );
  const dayReminders = todos.filter((todo) => todo.entryKind === "reminder" && !todo.isCompleted && todo.dueDate === selectedDate);
  const dayCalendar = calendarEvents.filter((event) => event.start.slice(0, 10) === selectedDate);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    editor.innerHTML = selectedNote?.format === "html"
      ? sanitizeRichText(selectedNote.content)
      : plainToRichText(selectedNote?.content ?? "");
    setContentDraft(selectedNote?.content ?? "");
    setFormatDraft(selectedNote?.format ?? "plain");
  }, [selectedId]);

  const saveDraft = useCallback(() => {
    if (!online || busy || !titleDraft.trim() || !isDirty || lastAttemptedDraft.current === draftSignature) return;
    lastAttemptedDraft.current = draftSignature;
    setNotice("正在自动保存…");
    void (async () => {
      const content = formatDraft === "html" && editorRef.current
        ? sanitizeRichText(editorRef.current.innerHTML)
        : contentDraft;
      if (selectedNote) {
        setNotice(await onUpdate(selectedNote, titleDraft.trim(), content, caseIdDraft || null)
          ? "已自动保存"
          : "自动保存失败，可点击重试");
        return;
      }
      const note = await onCreate(titleDraft.trim(), content, caseIdDraft || null);
      if (!note) {
        setNotice("自动保存失败，可点击重试");
        return;
      }
      setSelectedDate(today);
      setSelectedId(note.id);
      setTitleDraft(note.title);
      setContentDraft(note.content);
      setFormatDraft(note.format ?? "html");
      setCaseIdDraft(note.caseId ?? "");
      setNotice("已自动保存");
    })();
  }, [busy, caseIdDraft, contentDraft, draftSignature, formatDraft, isDirty, onCreate, onUpdate, online, selectedNote, titleDraft, today]);

  useEffect(() => {
    if (!online || busy || !titleDraft.trim() || !isDirty || lastAttemptedDraft.current === draftSignature) return;
    const timer = window.setTimeout(saveDraft, 700);
    return () => window.clearTimeout(timer);
  }, [busy, draftSignature, isDirty, online, saveDraft, saveRetry, titleDraft]);

  function syncEditor() {
    if (!editorRef.current) return;
    setFormatDraft("html");
    setContentDraft(sanitizeRichText(editorRef.current.innerHTML));
    setNotice("");
  }

  function formatEditor(command: string) {
    editorRef.current?.focus();
    document.execCommand(command);
    syncEditor();
  }

  function saveOnEditorExit(event: FocusEvent<HTMLInputElement | HTMLSelectElement>) {
    const editor = event.currentTarget.closest(".notebook-editor");
    if (event.relatedTarget instanceof Node && editor?.contains(event.relatedTarget)) return;
    if (event.relatedTarget instanceof Element && event.relatedTarget.closest(".notebook-heading")) return;
    if (event.relatedTarget instanceof Element && event.relatedTarget.closest(".daily-toolbar")) return;
    saveDraft();
  }

  function chooseNote(note: Note) {
    if (isDirty && !window.confirm("当前笔记有未保存的修改，确定放弃并切换吗？")) return;
    setSelectedId(note.id);
    setTitleDraft(note.title);
    setContentDraft(note.content);
    setFormatDraft(note.format ?? "plain");
    setCaseIdDraft(note.caseId ?? "");
    setNotice("");
  }

  function selectDate(date: string) {
    if (date === selectedDate) return;
    if (isDirty && !window.confirm("当前笔记有未保存的修改，确定放弃并切换日期吗？")) return;
    const next = notes.find((note) => noteDateKey(note) === date) ?? null;
    setSelectedDate(date);
    setSelectedId(next?.id ?? null);
    setTitleDraft(next?.title ?? "");
    setContentDraft(next?.content ?? "");
    setFormatDraft(next?.format ?? "plain");
    setCaseIdDraft(next?.caseId ?? "");
    setNotice("");
  }

  function startNote() {
    if (isDirty && !window.confirm("当前笔记有未保存的修改，确定放弃并新建吗？")) return;
    setSelectedDate(today);
    setSelectedId(null);
    setTitleDraft("");
    setContentDraft("");
    setFormatDraft("html");
    if (editorRef.current) editorRef.current.innerHTML = "";
    setCaseIdDraft(initialCaseId ?? "");
    setNotice("");
  }

  async function addToToday(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = captureText.trim();
    if (!text || busy || !online) return;
    if (captureKind === "idea") {
      const title = text.split("\n")[0].slice(0, 120) || "每日想法";
      const note = await onCreate(title, plainToRichText(text), initialCaseId ?? "", "idea");
      if (!note) {
        setNotice("加入今天清单失败，请重试");
        return;
      }
      setSelectedDate(today);
      setSelectedId(note.id);
      setTitleDraft(note.title);
      setContentDraft(note.content);
      setFormatDraft(note.format ?? "html");
      setCaseIdDraft(note.caseId ?? "");
    } else {
      const todo = await onCreateTodo(text, captureKind, today);
      if (!todo) {
        setNotice("加入今天清单失败，请重试");
        return;
      }
      setSelectedDate(today);
    }
    setCaptureText("");
    setNotice("已加入今天清单");
  }

  function retrySave() {
    lastAttemptedDraft.current = null;
    setNotice("");
    setSaveRetry((current) => current + 1);
  }

  async function removeNote() {
    if (!selectedNote || !window.confirm("确定删除这条笔记吗？此操作无法撤销。")) return;
    if (!await onDelete(selectedNote)) return;
    const nextNote = dayNotes.find((note) => note.id !== selectedNote.id) ?? null;
    setSelectedId(nextNote?.id ?? null);
    setTitleDraft(nextNote?.title ?? "");
    setContentDraft(nextNote?.content ?? "");
    setFormatDraft(nextNote?.format ?? "plain");
    setCaseIdDraft(nextNote?.caseId ?? "");
    setNotice("笔记已删除");
  }

  return (
    <div className="notebook-page">
      <header className="notebook-heading">
        <div><p className="eyebrow">每日清单 · 富文本 · 跨设备同步</p><h1>每日清单</h1><p>每天自动生成日期清单；想法、待办和提醒都记入当天，未完成待办次日自动顺延，并可从搜索、日历和 AI 助手回溯。</p></div>
        <div className="daily-heading-actions">
          <label className="secondary file-action">导入日历<input type="file" accept=".ics,text/calendar" disabled={!online || busy} onChange={(event) => {
            const file = event.target.files?.[0];
            if (file) void onImportCalendar(file).then(() => setNotice("日历事件已导入")).catch((reason) => setNotice(reason instanceof Error ? reason.message : "日历导入失败"));
            event.target.value = "";
          }} /></label>
          <button type="button" className={locationAlerts ? "primary" : "secondary"} onClick={onToggleLocationAlerts}>{locationAlerts ? "位置提醒已开启" : "开启位置提醒"}</button>
          <button type="button" className="secondary" disabled={selectedDate === today} onClick={() => selectDate(today)}>回到今天</button>
          <button type="button" className="primary" disabled={!online || busy} onClick={startNote}>＋ 新建笔记</button>
        </div>
      </header>
      <div className="daily-toolbar">
        <label htmlFor="daily-date">清单日期</label>
        <select id="daily-date" value={selectedDate} disabled={busy} onChange={(event) => selectDate(event.target.value)}>
          {dates.map((date) => <option key={date} value={date}>{date}{date === today ? "（今天）" : ""}</option>)}
        </select>
        <span>今天是 {today}</span>
      </div>
      {selectedDate === today ? (
        <form className="daily-capture" onSubmit={(event) => void addToToday(event)}>
          <select aria-label="内容类型" value={captureKind} disabled={!online || busy} onChange={(event) => setCaptureKind(event.target.value as DailyEntryKind)}>
            <option value="idea">想法</option>
            <option value="todo">待办</option>
            <option value="reminder">提醒</option>
          </select>
          <input aria-label="快速记录" maxLength={2000} value={captureText} disabled={!online || busy} onChange={(event) => setCaptureText(event.target.value)} placeholder="写下想法、待办或提醒，自动存入今天的清单…" />
          <button className="primary" disabled={!online || busy || !captureText.trim()}>加入今天清单</button>
        </form>
      ) : (
        <p className="daily-history-notice">正在查看历史清单。新内容会写入今天（{today}）。<button type="button" className="text-button" onClick={() => selectDate(today)}>回到今天记录</button></p>
      )}
      <div className="notebook-layout">
        <aside className="notebook-list-panel">
          <label className="case-list-search"><span>⌕</span><input aria-label="搜索本清单" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索本清单" /></label>
          <div className="daily-section">
            <div className="daily-section-title">待办与提醒 <span>{dayTodos.length}</span></div>
            {filteredTodos.map((todo) => (
              <article key={todo.id} className={`daily-todo-item ${todo.isCompleted ? "completed" : ""}`}>
                <div className="daily-todo-main">
                  <strong>{todo.title}</strong>
                  <span>{todo.entryKind === "reminder" ? "提醒" : "待办"} · 截止 {todo.dueDate} · 经办人 {todo.assignee}</span>
                  {(todo.repeat && todo.repeat !== "none") && <small className="daily-carry-badge">重复：{todo.repeat === "daily" ? "每天" : todo.repeat === "weekly" ? "每周" : "每月"}</small>}
                  {todo.location?.label && <small className="daily-carry-badge">到达 {todo.location.label} 时提醒</small>}
                  {todo.calendarSync && <small className="daily-carry-badge">已同步日历</small>}
                  {todo.carriedFrom && <small className="daily-carry-badge">由 {todo.carriedFrom} 顺延{todo.originalDueDate && todo.originalDueDate !== todo.dueDate ? ` · 原定 ${todo.originalDueDate}` : ""}</small>}
                </div>
                <div className="daily-todo-actions">
                  <button type="button" className="text-button" onClick={() => onToggleTodo(todo)}>{todo.isCompleted ? "恢复" : "完成"}</button>
                  <button type="button" className="text-button" onClick={() => onEditTodo(todo)}>修改</button>
                  <button type="button" className="text-button danger-text" onClick={() => onDeleteTodo(todo)}>删除</button>
                </div>
              </article>
            ))}
            {filteredTodos.length === 0 && <p className="daily-empty">{dayTodos.length ? "没有匹配的待办或提醒" : "该清单暂无待办或提醒"}</p>}
          </div>
          <div className="daily-section">
            <div className="daily-section-title">想法与笔记 <span>{dayNotes.length}</span></div>
            <div className="notebook-list">
              {filteredNotes.map((note) => (
                <article key={note.id} className={`notebook-list-item ${note.id === selectedId ? "selected" : ""}`}>
                  <button type="button" disabled={busy} onClick={() => chooseNote(note)}>
                    <strong>{note.title}</strong>
                    <span>{richTextToPlain(note.content).slice(0, 70) || "暂无内容"}</span>
                    <small>{caseTitles.get(note.caseId ?? "") ? `事项：${caseTitles.get(note.caseId ?? "")} · ` : ""}{formatTime(note.updatedAt)}</small>
                  </button>
                  <button type="button" className="text-button" disabled={!online || busy} onClick={() => onConvertNote(note)}>转为待办</button>
                </article>
              ))}
              {filteredNotes.length === 0 && <p className="notebook-empty">{dayNotes.length ? "没有匹配的笔记" : "该清单还没有笔记"}</p>}
            </div>
          </div>
        </aside>
        <div className="notebook-editor">
          <label className="field-label" htmlFor="note-title">标题</label>
          <input id="note-title" maxLength={120} value={titleDraft} disabled={!online || busy} onBlur={saveOnEditorExit} onChange={(event) => { setTitleDraft(event.target.value); setNotice(""); }} placeholder="给这篇笔记起个标题" />
          <label className="field-label" htmlFor="note-case">关联事项 <span>可选</span></label>
          <select id="note-case" value={caseIdDraft} disabled={!online || busy} onBlur={saveOnEditorExit} onChange={(event) => { setCaseIdDraft(event.target.value); setNotice(""); }}>
            <option value="">不关联事项</option>
            {cases.map((record) => <option key={record.id} value={record.id}>{record.title}</option>)}
          </select>
          <label className="field-label" htmlFor="note-content">富文本内容</label>
          <div className="rich-toolbar" role="toolbar" aria-label="文本格式">
            <button type="button" disabled={!online || busy} onMouseDown={(event) => event.preventDefault()} onClick={() => formatEditor("bold")}><strong>B</strong></button>
            <button type="button" disabled={!online || busy} onMouseDown={(event) => event.preventDefault()} onClick={() => formatEditor("italic")}><em>I</em></button>
            <button type="button" disabled={!online || busy} onMouseDown={(event) => event.preventDefault()} onClick={() => formatEditor("underline")}><u>U</u></button>
            <button type="button" disabled={!online || busy} onMouseDown={(event) => event.preventDefault()} onClick={() => formatEditor("insertUnorderedList")}>列表</button>
            <button type="button" disabled={!online || busy} onMouseDown={(event) => event.preventDefault()} onClick={() => formatEditor("insertOrderedList")}>编号</button>
          </div>
          <div
            id="note-content"
            ref={editorRef}
            className="rich-editor"
            contentEditable={online && !busy}
            suppressContentEditableWarning
            role="textbox"
            aria-multiline="true"
            onInput={syncEditor}
          />
          <div className="notebook-editor-foot">
            <span>{selectedNote ? `${selectedDate} · 上次更新：${formatTime(selectedNote.updatedAt)}` : `新笔记 · 将存入 ${today}`} · {richTextToPlain(contentDraft).length}/20000</span>
            <div>
              {notice && <span role="status">{notice}</span>}
              {notice.includes("失败") && <button type="button" className="text-button" disabled={!online || busy} onClick={retrySave}>重试</button>}
              {selectedNote && <button type="button" className="danger-button" disabled={!online || busy} onClick={() => void removeNote()}>删除</button>}
            </div>
          </div>
          {!online && <p className="hint-text">离线时无法保存笔记；请恢复网络后重试。</p>}
        </div>
      </div>
      <section className="daily-calendar">
        <div className="daily-section-title">当天日历 <span>{dayReminders.length + dayCalendar.length}</span></div>
        {dayReminders.length === 0 && dayCalendar.length === 0
          ? <p className="daily-empty">当天没有提醒或已连接日历的事件。</p>
          : <div className="daily-calendar-grid">
              {dayReminders.map((todo) => <article key={`reminder-${todo.id}`} className="daily-calendar-event"><strong>{todo.title}</strong><span>每日提醒 · {todo.assignee}</span></article>)}
              {dayCalendar.map((event) => <article key={event.id} className="daily-calendar-event"><strong>{event.title}</strong><span>{event.allDay ? "全天" : event.start.slice(11, 16)} · {event.location || event.source}</span></article>)}
            </div>}
      </section>
      <p className="notebook-storage-note">清单与事项数据保存在同一 OSS 数据对象中。此应用不提供独立权限或私密空间，请勿记录不适合共享的敏感信息。</p>
    </div>
  );
}

function FileLibraryPage({
  files,
  busy,
  online,
  notice,
  onDismissNotice,
  onAdd,
  onEdit,
  onDelete,
  onOpen,
  onOcr,
  ocrBusy,
}: {
  files: LibraryFile[];
  busy: boolean;
  online: boolean;
  notice: string;
  onDismissNotice: () => void;
  onAdd: (file: File, description: string) => void;
  onEdit: (file: LibraryFile, filename: string, description: string) => Promise<void>;
  onDelete: (file: LibraryFile) => void;
  onOpen: (file: LibraryFile) => void;
  onOcr: (file: LibraryFile) => Promise<string>;
  ocrBusy: boolean;
}) {
  const [query, setQuery] = useState("");
  const [description, setDescription] = useState("");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [filenameDraft, setFilenameDraft] = useState("");
  const [descriptionDraft, setDescriptionDraft] = useState("");
  const filteredFiles = files.filter((file) =>
    `${file.filename}\n${file.description}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
  );

  function addFile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedFile) return;
    onAdd(selectedFile, description);
    setSelectedFile(null);
    setDescription("");
    const input = event.currentTarget.elements.namedItem("library-file");
    if (input instanceof HTMLInputElement) input.value = "";
  }

  async function saveEdit(file: LibraryFile) {
    await onEdit(file, filenameDraft, descriptionDraft);
    setEditingId(null);
  }

  return (
    <div className="file-library-page">
      <div className="file-library-heading">
        <div><p className="eyebrow">统一材料管理</p><h1>文件库</h1><p>添加常用文件、维护文件名称和说明；与事项附件相同的文件内容只保存一份。</p></div>
      </div>
      {notice && <div className="case-list-notice" role="status"><span>{notice}</span><button type="button" onClick={onDismissNotice}>关闭</button></div>}
      <form className="file-library-upload" onSubmit={addFile}>
        <label className="file-library-upload-label">
          <span>选择文件</span>
          <input
            name="library-file"
            type="file"
            accept={ATTACHMENT_ACCEPT}
            disabled={!online || busy}
            onChange={(event) => setSelectedFile(event.currentTarget.files?.[0] ?? null)}
          />
        </label>
        <span className="file-library-selected" title={selectedFile?.name}>{selectedFile?.name ?? "尚未选择文件"}</span>
        <input
          aria-label="文件说明"
          maxLength={2000}
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          placeholder="文件说明（可选）"
          disabled={!online || busy}
        />
        <button type="submit" className="primary" disabled={!online || busy || !selectedFile}>{busy ? "处理中…" : "添加到文件库"}</button>
      </form>
      <div className="file-library-toolbar">
        <label className="case-list-search"><span>⌕</span><input aria-label="筛选文件库" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="按文件名称或说明筛选" /></label>
        <span>共 {files.length} 个文件</span>
      </div>
      <div className="file-library-table-wrap">
        <table className="file-library-table">
          <thead><tr><th>文件名称</th><th>说明</th><th>大小</th><th>更新时间</th><th>操作</th></tr></thead>
          <tbody>
            {filteredFiles.map((file) => (
              <tr key={file.id}>
                <td className="file-library-name">
                  {editingId === file.id ? (
                    <form className="file-library-editor" onSubmit={(event) => { event.preventDefault(); void saveEdit(file).catch(() => {}); }}>
                      <input autoFocus aria-label="文件名称" required maxLength={120} value={filenameDraft} onChange={(event) => setFilenameDraft(event.target.value)} />
                      <input aria-label="文件说明" maxLength={2000} value={descriptionDraft} onChange={(event) => setDescriptionDraft(event.target.value)} />
                      <button type="submit" className="text-button" disabled={!online || busy || !filenameDraft.trim()}>保存</button>
                      <button type="button" className="text-button" onClick={() => setEditingId(null)}>取消</button>
                    </form>
                  ) : <button type="button" className="attachment-link" onClick={() => onOpen(file)}>{file.filename}</button>}
                  <small>{file.syncMessage}</small>
                </td>
                <td className="file-library-description">{file.description || "—"}</td>
                <td>{file.size >= 1024 * 1024 ? `${(file.size / (1024 * 1024)).toFixed(1)} MB` : `${(file.size / 1024).toFixed(0)} KB`}</td>
                <td>{formatTime(file.updatedAt)}</td>
                <td><div className="case-row-actions">
                  <button type="button" className="text-button" disabled={busy} onClick={() => onOpen(file)}>打开</button>
                  {/\.(png|jpe?g|webp|bmp|gif|avif)$/i.test(file.filename) && <button type="button" className="text-button" disabled={!online || busy || ocrBusy} onClick={() => void onOcr(file).then((text) => window.alert(`识别结果已保存：${text.slice(0, 80)}`)).catch((reason) => window.alert(reason instanceof Error ? reason.message : "识别失败"))}>{ocrBusy ? "识别中…" : "识别文字"}</button>}
                  <button type="button" className="text-button" disabled={!online || busy} onClick={() => {
                    setEditingId(file.id);
                    setFilenameDraft(file.filename);
                    setDescriptionDraft(file.description);
                  }}>修改</button>
                  <button type="button" className="text-button danger-text" disabled={!online || busy} onClick={() => onDelete(file)}>删除</button>
                </div></td>
              </tr>
            ))}
            {filteredFiles.length === 0 && <tr><td className="case-table-empty" colSpan={5}>{files.length ? "没有符合筛选条件的文件" : "文件库为空，可从上方添加文件"}</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function CaseListPage({
  cases,
  busy,
  online,
  selectedCaseIds,
  notice,
  onDismissNotice,
  onSelectionChange,
  onDeleteSelected,
  onDelete,
  onRename,
  onFlags,
  onOpen,
  onImport,
}: {
  cases: CaseRecord[];
  busy: boolean;
  online: boolean;
  selectedCaseIds: string[];
  notice: string;
  onDismissNotice: () => void;
  onSelectionChange: (ids: string[]) => void;
  onDeleteSelected: () => void;
  onDelete: (record: CaseRecord) => void;
  onRename: (record: CaseRecord, title: string) => Promise<void>;
  onFlags: (record: CaseRecord, patch: Pick<CaseRecord, "isImportant" | "isOnHold">) => void;
  onOpen: (record: CaseRecord) => void;
  onImport: (file: File) => void;
}) {
  const [query, setQuery] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState("");
  const filteredCases = cases.filter((record) =>
    `${record.title}\n${record.source}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
  );
  const visibleIds = filteredCases.map((record) => record.id);
  const allVisibleSelected = visibleIds.length > 0 && visibleIds.every((id) => selectedCaseIds.includes(id));

  function toggleCase(id: string) {
    onSelectionChange(selectedCaseIds.includes(id)
      ? selectedCaseIds.filter((selectedId) => selectedId !== id)
      : [...selectedCaseIds, id]);
  }

  function toggleVisibleCases() {
    onSelectionChange(allVisibleSelected
      ? selectedCaseIds.filter((id) => !visibleIds.includes(id))
      : [...new Set([...selectedCaseIds, ...visibleIds])]);
  }

  async function saveName(record: CaseRecord) {
    await onRename(record, titleDraft);
    setEditingId(null);
    setTitleDraft("");
  }

  function chooseImportFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (file) onImport(file);
  }

  return (
    <div className="case-list-page">
      <div className="case-list-page-heading">
        <div><p className="eyebrow">事项管理</p><h1>事项清单</h1><p>共 {cases.length} 项，可在此统一维护名称与列表状态。</p></div>
      </div>
      {notice && <div className="case-list-notice" role="status"><span>{notice}</span><button type="button" onClick={onDismissNotice}>关闭</button></div>}
      <div className="case-list-toolbar">
        <label className="case-list-search"><span>⌕</span><input aria-label="筛选事项" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="按事项名称或来源筛选" /></label>
        <div className="case-list-actions">
          <span className="case-selection-count">已选 {selectedCaseIds.length} 项</span>
          <button type="button" className="danger-button" disabled={!online || busy || selectedCaseIds.length === 0} onClick={onDeleteSelected}>批量删除</button>
          <label className={`secondary case-import-button ${!online || busy ? "disabled" : ""}`}>
            批量导入 Excel
            <input type="file" accept=".xlsx,.xls" disabled={!online || busy} onChange={chooseImportFile} />
          </label>
        </div>
      </div>
      <div className="case-table-wrap">
        <table className="case-table">
          <thead><tr>
            <th className="case-select-column"><input type="checkbox" aria-label="选择当前筛选的全部事项" checked={allVisibleSelected} onChange={toggleVisibleCases} /></th>
            <th>事项名称</th><th>事项来源</th><th>办理状态</th><th>置顶/置底</th><th>更新时间</th><th>操作</th>
          </tr></thead>
          <tbody>
            {filteredCases.map((record) => {
              const progress = getCaseProgress(record);
              const category = getCaseCategory(record);
              const categoryLabel = { pending: "未办理", handling: "办理中", completed: "已完成", held: "搁置" }[category];
              return (
                <tr key={record.id}>
                  <td className="case-select-column"><input type="checkbox" aria-label={`选择事项：${record.title}`} checked={selectedCaseIds.includes(record.id)} onChange={() => toggleCase(record.id)} /></td>
                  <td className="case-table-title">
                    {editingId === record.id ? (
                      <form className="case-title-editor" onSubmit={(event) => { event.preventDefault(); void saveName(record).catch(() => {}); }}>
                        <input autoFocus aria-label="事项名称" required maxLength={160} value={titleDraft} onChange={(event) => setTitleDraft(event.target.value)} />
                        <button type="submit" className="text-button" disabled={!online || busy || !titleDraft.trim()}>保存</button>
                        <button type="button" className="text-button" onClick={() => setEditingId(null)}>取消</button>
                      </form>
                    ) : <strong>{record.title}</strong>}
                  </td>
                  <td className="case-table-source" title={record.source}>{record.source}</td>
                  <td><span className={`case-status-pill ${category}`}>{categoryLabel}</span><small>{progress.done}/{progress.total} 步</small></td>
                  <td className="case-table-flags">
                    {record.isImportant && <span className="case-badge important">★ 置顶</span>}
                    {record.isOnHold && <span className="case-badge on-hold">置底</span>}
                    {!record.isImportant && !record.isOnHold && <span className="muted">—</span>}
                  </td>
                  <td>{formatTime(record.updatedAt)}</td>
                  <td><div className="case-row-actions">
                    <button type="button" className="text-button" disabled={!online || busy} onClick={() => onOpen(record)}>办理</button>
                    <button type="button" className="text-button" disabled={!online || busy} onClick={() => { setEditingId(record.id); setTitleDraft(record.title); }}>改名</button>
                    <button type="button" className="text-button" disabled={!online || busy} onClick={() => onFlags(record, { isImportant: !record.isImportant, isOnHold: false })}>{record.isImportant ? "取消置顶" : "置顶"}</button>
                    <button type="button" className="text-button" disabled={!online || busy} onClick={() => onFlags(record, { isImportant: false, isOnHold: !record.isOnHold })}>{record.isOnHold ? "取消置底" : "置底"}</button>
                    <button type="button" className="text-button danger-text" disabled={!online || busy} onClick={() => onDelete(record)}>删除</button>
                  </div></td>
                </tr>
              );
            })}
            {filteredCases.length === 0 && <tr><td className="case-table-empty" colSpan={7}>{cases.length ? "没有符合筛选条件的事项" : "暂无事项，请导入 Excel 或新建事项"}</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function AnalysisCard({
  analysis,
  visible,
  onToggle,
}: {
  analysis: NonNullable<Step["attachments"][number]["analysis"]>;
  visible: boolean;
  onToggle: () => void;
}) {
  const groups = [
    ["材料关键信息", analysis.keyFacts],
    ["待核对点", analysis.checks],
    ["下一步建议", analysis.nextSteps],
    ["注意事项", analysis.cautions],
    ["需人工核实", analysis.humanVerification],
  ] as const;
  return (
    <div className="analysis-card">
      <div className="analysis-title">
        <span>AI 材料整理</span>
        <div><small>{formatTime(analysis.generatedAt)}</small><button type="button" className="text-button" onClick={onToggle}>{visible ? "隐藏" : "显示"}</button></div>
      </div>
      {visible && <>
        <p className="analysis-summary">{analysis.summary}</p>
        {groups.filter(([, items]) => items.length > 0).map(([title, items]) => <div className="analysis-group" key={title}><strong>{title}</strong><ul>{items.map((item, index) => <li key={`${title}-${index}`}>{item}</li>)}</ul></div>)}
        <p className="analysis-disclaimer">{analysis.disclaimer}</p>
      </>}
    </div>
  );
}

function AuditChecklist({
  record,
  handlingPathTitle,
  onClose,
}: {
  record: CaseRecord;
  handlingPathTitle: string;
  onClose: () => void;
}) {
  const [generatedAt] = useState(() => new Date().toISOString());
  const reportRef = useRef<HTMLElement>(null);
  const currentStep = record.steps.find((step) => step.status !== "completed");
  const procurementSteps = record.steps.find((step) => step.id === "process-handle")?.procurementSteps ?? [];
  const completedCount = record.steps.filter((step) => step.status === "completed").length +
    procurementSteps.filter((step) => step.status === "completed").length;
  const totalCount = record.steps.length + procurementSteps.length;
  const attachments = record.steps.flatMap((step) => [
    ...step.attachments,
    ...(step.procurementSteps ?? []).flatMap((procurementStep) => procurementStep.attachments ?? []),
  ]);
  const downloadPackage = async () => {
    const [{ default: JSZip }, { default: html2canvas }, { jsPDF }] = await Promise.all([
      import("jszip"),
      import("html2canvas"),
      import("jspdf"),
    ]);
    const zip = new JSZip();
    if (reportRef.current) {
      const canvas = await html2canvas(reportRef.current, {
        scale: 1.5,
        useCORS: true,
        backgroundColor: "#ffffff",
        logging: false,
        windowWidth: reportRef.current.scrollWidth,
        windowHeight: reportRef.current.scrollHeight,
      });
      const pdf = new jsPDF({ unit: "pt", format: "a4", orientation: "portrait" });
      const pageWidth = 595;
      const pageHeight = 842;
      const margin = 20;
      const contentWidth = pageWidth - margin * 2;
      const sliceHeight = Math.floor((pageHeight - margin * 2) * canvas.width / contentWidth);
      let offset = 0;
      let firstPage = true;
      while (offset < canvas.height) {
        if (!firstPage) pdf.addPage();
        const height = Math.min(sliceHeight, canvas.height - offset);
        const slice = document.createElement("canvas");
        slice.width = canvas.width;
        slice.height = height;
        slice.getContext("2d")?.drawImage(canvas, 0, offset, canvas.width, height, 0, 0, canvas.width, height);
        const imageHeight = height * contentWidth / canvas.width;
        pdf.addImage(slice.toDataURL("image/jpeg", 0.92), "JPEG", margin, margin, contentWidth, imageHeight);
        offset += height;
        firstPage = false;
      }
      zip.file("事项办理报告.pdf", pdf.output("arraybuffer"));
    }

    const seen = new Set<string>();
    for (const attachment of attachments) {
      const key = `${attachment.filename}\u0000${attachment.size}`;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        const downloadUrl = await getAttachmentUrl(attachment.objectKey);
        const response = await fetch(downloadUrl);
        if (!response.ok) throw new Error("附件下载失败");
        const bytes = await response.arrayBuffer();
        if (bytes.byteLength === 0) throw new Error("附件为空");
        zip.file(attachment.filename, bytes);
      } catch (reason) {
        zip.file(`下载失败/${attachment.filename}.txt`, `附件下载失败：${attachment.filename}\n${reason instanceof Error ? reason.message : "未知错误"}`);
      }
    }
    const blob = await zip.generateAsync({ type: "blob" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${record.title.replace(/[\\/:*?"<>|]/g, "_")}-送审材料.zip`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };
  const statusText = (completed: boolean, current: boolean) => completed ? "已完成" : current ? "办理中" : "待办理";
  const renderAttachments = (items: Attachment[]) => items.length === 0 ? (
    <p className="audit-empty">无附件</p>
  ) : (
    <ul className="audit-attachment-list">
      {items.map((attachment) => (
        <li key={attachment.id}>
          <span className="audit-checkbox">□</span>
          <div><strong>{attachment.filename}</strong><small>{attachment.size >= 1024 * 1024 ? `${(attachment.size / (1024 * 1024)).toFixed(1)} MB` : attachment.size >= 1024 ? `${(attachment.size / 1024).toFixed(1)} KB` : `${attachment.size} B`} · 上传人 {attachment.uploadedBy} · {formatTime(attachment.uploadedAt)}</small></div>
        </li>
      ))}
    </ul>
  );

  return (
    <div className="audit-checklist-overlay" role="dialog" aria-modal="true" aria-label="事项办理送审清单">
      <div className="audit-checklist-toolbar">
        <strong>送审清单预览</strong>
        <div>
          <button className="secondary" onClick={onClose}>返回</button>
          <button className="secondary" onClick={() => void downloadPackage()}>打包报告及附件</button>
          <button className="primary" onClick={() => window.print()}>打印 / 保存为 PDF</button>
        </div>
      </div>
      <article ref={reportRef} className="audit-checklist-document">
        <header className="audit-document-header">
          <p>事项办理材料</p>
          <h1>事项办理送审清单</h1>
          <span>生成时间：{formatTime(generatedAt)}</span>
        </header>

        <section className="audit-document-section">
          <h2>一、事项基本信息</h2>
          <table className="audit-info-table"><tbody>
            <tr><th>事项名称</th><td>{record.title}</td><th>办理路径</th><td>{handlingPathTitle}</td></tr>
            <tr><th>事项编号</th><td colSpan={3}>{record.id}</td></tr>
            <tr><th>事项来源</th><td colSpan={3}>{record.source}</td></tr>
            <tr><th>事项说明</th><td colSpan={3}>{record.description || "未填写"}</td></tr>
            <tr><th>建档时间</th><td>{formatTime(record.createdAt)}</td><th>最近更新</th><td>{formatTime(record.updatedAt)}</td></tr>
            <tr><th>流程进度</th><td>{completedCount} / {totalCount} 步已完成</td><th>附件数量</th><td>{attachments.length} 份</td></tr>
          </tbody></table>
        </section>

        <section className="audit-document-section">
          <h2>二、办理流程与材料清单</h2>
          {record.steps.map((step, index) => {
            const isCurrent = currentStep?.id === step.id;
            return (
              <section className="audit-process-step" key={step.id}>
                <header className="audit-process-heading">
                  <h3>{index + 1}. {step.stageTitle} · {step.title}</h3>
                  <strong>{statusText(step.status === "completed", isCurrent)}</strong>
                </header>
                <p className="audit-guidance"><b>办理提示：</b>{step.guidance}</p>
                <p className="audit-record"><b>办理记录：</b>{step.note || "未填写"}</p>
                {step.status === "completed" && <p className="audit-meta">完成时间：{formatTime(step.completedAt)}　办理人：{step.completedBy || "未记录"}</p>}
                {step.humanReview && <p className="audit-meta">人工确认：{step.humanReview.decision === "approved" ? "确认通过" : "退回补充"}　确认人：{step.humanReview.reviewer}　时间：{formatTime(step.humanReview.reviewedAt)}{step.humanReview.comment ? `　意见：${step.humanReview.comment}` : ""}</p>}
                <div className="audit-step-attachments"><b>办理依据材料（{step.attachments.length} 份）</b>{renderAttachments(step.attachments)}</div>
                {step.procurementSteps?.map((procurementStep, procurementIndex) => {
                  const isCurrentProcurement = isCurrent && procurementSteps.find((item) => item.status !== "completed")?.id === procurementStep.id;
                  return (
                    <section className="audit-procurement-step" key={procurementStep.id}>
                      <header className="audit-process-heading">
                        <h4>{index + 1}.{procurementIndex + 1} {procurementStep.title}</h4>
                        <strong>{statusText(procurementStep.status === "completed", isCurrentProcurement)}</strong>
                      </header>
                      <p className="audit-guidance"><b>办理提示：</b>{procurementStep.guidance}</p>
                      <p className="audit-record"><b>办理记录：</b>{procurementStep.note || "未填写"}</p>
                      {procurementStep.status === "completed" && <p className="audit-meta">完成时间：{formatTime(procurementStep.completedAt)}　办理人：{procurementStep.completedBy || "未记录"}</p>}
                      <div className="audit-step-attachments"><b>本步骤附件（{procurementStep.attachments?.length ?? 0} 份）</b>{renderAttachments(procurementStep.attachments ?? [])}</div>
                    </section>
                  );
                })}
              </section>
            );
          })}
        </section>

        <section className="audit-document-section">
          <h2>三、送审核对</h2>
          <ul className="audit-review-checklist">
            <li><span>□</span>事项来源、办理记录及流程状态与实际情况一致</li>
            <li><span>□</span>纸质材料或电子附件齐全，且与本清单逐项核对</li>
            <li><span>□</span>需人工确认的事项已由工作人员核验并签署意见</li>
          </ul>
          <table className="audit-signature-table"><tbody>
            <tr><th>送审单位（盖章）</th><th>经办人</th><th>送审日期</th></tr>
            <tr><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td></tr>
            <tr><th colSpan={3}>审核意见</th></tr>
            <tr><td colSpan={3}>&nbsp;</td></tr>
          </tbody></table>
        </section>
        <p className="audit-document-note">本清单根据系统当前记录整理生成，仅供送审整理和打印核对；请与原始凭证、附件原件及单位档案要求核验。附件目录不包含附件文件本身，原件请另行提供或按单位要求归档。</p>
      </article>
    </div>
  );
}

function ProcurementSettings({
  modes,
  busy,
  online,
  onSave,
  onCancel,
}: {
  modes: ProcurementMode[];
  busy: boolean;
  online: boolean;
  onSave: (modes: ProcurementMode[]) => void;
  onCancel: () => void;
}) {
  const [drafts, setDrafts] = useState(modes);

  useEffect(() => setDrafts(modes), [modes]);

  function updateStep(modeId: string, stepId: string, patch: Partial<ProcurementMode["steps"][number]>) {
    setDrafts((current) => current.map((mode) => mode.id === modeId
      ? { ...mode, steps: mode.steps.map((step) => step.id === stepId ? { ...step, ...patch } : step) }
      : mode));
  }

  function moveStep(modeId: string, index: number, direction: -1 | 1) {
    setDrafts((current) => current.map((mode) => {
      if (mode.id !== modeId) return mode;
      const target = index + direction;
      if (target < 0 || target >= mode.steps.length) return mode;
      const steps = [...mode.steps];
      [steps[index], steps[target]] = [steps[target], steps[index]];
      return { ...mode, steps };
    }));
  }

  function removeStep(modeId: string, stepId: string) {
    setDrafts((current) => current.map((mode) => mode.id === modeId && mode.steps.length > 1
      ? { ...mode, steps: mode.steps.filter((step) => step.id !== stepId) }
      : mode));
  }

  function addStep(modeId: string) {
    setDrafts((current) => current.map((mode) => mode.id === modeId && mode.steps.length < 50
      ? { ...mode, steps: [...mode.steps, { id: crypto.randomUUID(), title: "", guidance: "" }] }
      : mode));
  }

  return (
    <main className="settings-page">
      <div className="settings-heading">
        <div><p className="eyebrow">办理流程设置</p><h1>采购模式步骤</h1><p>分别设置五种采购模式的步骤、提示和先后顺序。保存后新选该模式的事项使用新配置；已开始办理的事项保留原步骤快照。</p></div>
        <button className="secondary" onClick={onCancel}>返回事项台账</button>
      </div>
      <div className="settings-caution"><strong>请先核对单位制度</strong><span>以下为可编辑的示例流程，不代表法定、统一或本单位正式要求。请由负责人员按现行制度配置并审核后再用于实际事项。</span></div>
      <form onSubmit={(event) => { event.preventDefault(); onSave(drafts); }}>
        <div className="settings-mode-grid">
          {drafts.map((mode) => (
            <section className="settings-mode-card" key={mode.id}>
              <div className="settings-mode-title"><div><p className="eyebrow">采购模式</p><h2>{mode.title}</h2></div><span>{mode.steps.length} 步</span></div>
              <ol className="settings-step-list">
                {mode.steps.map((step, index) => (
                  <li key={step.id} className="settings-step">
                    <span className="settings-step-number">{index + 1}</span>
                    <div className="settings-step-fields">
                      <label>步骤名称<input value={step.title} required maxLength={120} onChange={(event) => updateStep(mode.id, step.id, { title: event.target.value })} placeholder="填写办理步骤名称" /></label>
                      <label>办理提示<textarea value={step.guidance} maxLength={2000} rows={2} onChange={(event) => updateStep(mode.id, step.id, { guidance: event.target.value })} placeholder="填写记录要求或注意事项（可选）" /></label>
                    </div>
                    <div className="settings-step-controls">
                      <button type="button" className="icon-button" aria-label="上移步骤" disabled={index === 0 || busy} onClick={() => moveStep(mode.id, index, -1)}>↑</button>
                      <button type="button" className="icon-button" aria-label="下移步骤" disabled={index === mode.steps.length - 1 || busy} onClick={() => moveStep(mode.id, index, 1)}>↓</button>
                      <button type="button" className="icon-button danger-icon" aria-label="删除步骤" disabled={mode.steps.length <= 1 || busy} onClick={() => removeStep(mode.id, step.id)}>×</button>
                    </div>
                  </li>
                ))}
              </ol>
              <button type="button" className="add-procurement-step" disabled={mode.steps.length >= 50 || busy} onClick={() => addStep(mode.id)}>＋ 添加办理步骤</button>
            </section>
          ))}
        </div>
        <div className="settings-footer"><p>每种采购模式至少保留 1 步，每种最多 50 步。只有当前步骤填写记录并标记完成后，系统才会开放下一步。</p><div><button type="button" className="secondary" onClick={onCancel}>取消</button><button className="primary" disabled={busy || !online}>{busy ? "正在保存…" : "保存五种模式设置"}</button></div></div>
      </form>
    </main>
  );
}

function AiSettings({
  initial,
  busy,
  onSave,
  onCancel,
}: {
  initial: AiPreferences;
  busy: boolean;
  onSave: (preferences: AiPreferences) => void | Promise<void>;
  onCancel: () => void;
}) {
  const [preferences, setPreferences] = useState(initial);

  function changeProvider(provider: AiPreferences["provider"]) {
    setPreferences({ ...getDefaultAiPreferences(provider), apiKey: preferences.apiKey });
  }

  return (
    <main className="settings-page">
      <div className="settings-heading">
        <div><p className="eyebrow">AI 辅助整理</p><h1>AI 服务设置</h1><p>选择阿里云百炼或腾讯混元，配置 API Key 和模型后，可解读 PDF/TXT 附件并生成核对建议。</p></div>
        <button className="secondary" onClick={onCancel}>返回事项台账</button>
      </div>
      <div className="settings-caution ai-settings-caution">
        <strong>材料发送说明</strong>
        <span>AI 服务商、模型和 API Key 会保存到 OSS 事项数据，其他设备打开应用后会自动读取。解读时会从 OSS 读取附件，在本机提取文本并直接发送给所选 AI 服务商；请确认材料符合单位的数据处理要求。</span>
      </div>
      <form className="ai-settings-form" onSubmit={(event) => { event.preventDefault(); onSave(preferences); }}>
        <label>AI 服务商
          <select value={preferences.provider} onChange={(event) => changeProvider(event.target.value as AiPreferences["provider"])}>
            <option value="aliyun">阿里云百炼</option>
            <option value="tencent">腾讯混元</option>
          </select>
        </label>
        <label>API Key
          <input type="password" autoComplete="new-password" value={preferences.apiKey} onChange={(event) => setPreferences((current) => ({ ...current, apiKey: event.target.value }))} placeholder="粘贴服务商控制台创建的 API Key" />
        </label>
        <label>模型名称
          <input required value={preferences.model} onChange={(event) => setPreferences((current) => ({ ...current, model: event.target.value }))} />
        </label>
        <p className="muted">当前接口：{aiProviders[preferences.provider].endpoint}</p>
        <div className="ai-provider-links">
          {preferences.provider === "aliyun"
            ? <a href="https://bailian.console.aliyun.com/" target="_blank" rel="noreferrer">打开阿里云百炼控制台</a>
            : <a href="https://console.cloud.tencent.com/hunyuan/start" target="_blank" rel="noreferrer">打开腾讯混元控制台</a>}
        </div>
        <div className="settings-footer"><p>默认模型：{aiProviders[preferences.provider].model}。可按账号开通情况修改。</p><div><button type="button" className="secondary" disabled={busy} onClick={onCancel}>取消</button><button className="primary" disabled={busy}>{busy ? "正在保存到 OSS…" : "保存 AI 设置"}</button></div></div>
      </form>
    </main>
  );
}

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
}

export default App;
