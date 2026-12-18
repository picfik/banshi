const ALLOWED_TAGS = new Set(["B", "STRONG", "I", "EM", "U", "S", "P", "BR", "UL", "OL", "LI", "A", "CODE", "BLOCKQUOTE", "SPAN"]);

function cleanNode(node: Node, document: Document): void {
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) continue;
    if (child.nodeType !== Node.ELEMENT_NODE) {
      child.parentNode?.removeChild(child);
      continue;
    }
    const element = child as Element;
    if (!ALLOWED_TAGS.has(element.tagName)) {
      const text = document.createTextNode(element.textContent ?? "");
      element.parentNode?.replaceChild(text, element);
      continue;
    }
    for (const attribute of Array.from(element.attributes)) {
      const keepHref = element.tagName === "A" && attribute.name === "href" && /^(https?:|mailto:)/i.test(attribute.value);
      const keepTodoId = element.tagName === "SPAN" && attribute.name === "data-todo-id";
      const keepTodoCheck = element.tagName === "SPAN" && attribute.name === "data-todo-check";
      const keepBackNote = element.tagName === "SPAN" && attribute.name === "data-back-note";
      const keepBackText = element.tagName === "SPAN" && attribute.name === "data-back-text";
      const keepTodoClass = element.tagName === "SPAN" && attribute.name === "class" &&
        /^(todo-mark|todo-done|todo-carry|todo-checkbox|checked|todo-back-link)( (todo-mark|todo-done|todo-carry|todo-checkbox|checked|todo-back-link))*$/.test(attribute.value);
      const keepQuillClass = attribute.name === "class" && /(^|\s)ql-(indent-\d+|align-\w+|direction-\w+)(?=\s|$)/.test(attribute.value) &&
        attribute.value.split(/\s+/).every((part) => !part || part.startsWith("ql-"));
      const keepListStart = (element.tagName === "OL") && attribute.name === "start" && /^\d+$/.test(attribute.value);
      if (!keepHref && !keepTodoId && !keepTodoCheck && !keepBackNote && !keepBackText && !keepTodoClass && !keepQuillClass && !keepListStart) element.removeAttribute(attribute.name);
    }
    if (element.tagName === "A") {
      element.setAttribute("rel", "noreferrer");
      element.setAttribute("target", "_blank");
    }
    cleanNode(element, document);
  }
}

export function sanitizeRichText(html: string): string {
  if (!html) return "";
  const document = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  cleanNode(document.body, document);
  return document.body.innerHTML.slice(0, 20000);
}

export function richTextToPlain(html: string): string {
  if (!html) return "";
  const document = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  return (document.body.textContent ?? "").replace(/\s+/g, " ").trim();
}

export function plainToRichText(text: string): string {
  const escaped = text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
  return escaped.split("\n").map((line) => `<p>${line || "&nbsp;"}</p>`).join("");
}
