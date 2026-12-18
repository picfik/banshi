type QuillModule = typeof import("quill");

let quillPromise: Promise<[QuillModule, unknown]> | null = null;

export function preloadQuill(): void {
  if (!quillPromise) {
    quillPromise = Promise.all([import("quill"), import("quill/dist/quill.snow.css")]);
    quillPromise.catch(() => {});
  }
}

export async function loadQuill(): Promise<[QuillModule, unknown]> {
  preloadQuill();
  const pending = quillPromise;
  if (!pending) throw new Error("富文本编辑器加载失败");
  try {
    return await pending;
  } catch {
    quillPromise = null;
    preloadQuill();
    const retried = quillPromise;
    if (!retried) throw new Error("富文本编辑器加载失败");
    return await retried;
  }
}
