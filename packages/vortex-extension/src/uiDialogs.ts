/** Reads and drives the modal dialogs Vortex's UI shows, from its renderer's DOM. */

export type UiControlKind = "button" | "link" | "checkbox" | "radio" | "select" | "text";

export interface UiControl {
  /** Position among the dialog's controls; pass it back to actOnUiDialog. */
  ref: number;
  kind: UiControlKind;
  label: string;
  id?: string;
  disabled?: boolean;
  /** checkbox/radio */
  checked?: boolean;
  /** radio group name */
  name?: string;
  /** select/text current value */
  value?: string;
  options?: Array<{ value: string; label: string }>;
}

export interface UiDialog {
  /** Position among open dialogs, oldest first (the last one is on top). */
  ref: number;
  id?: string;
  title: string;
  text: string;
  controls: UiControl[];
  /** Set when controls were cut off at MAX_CONTROLS. */
  truncatedControls?: number;
}

export type UiDialogStep =
  | { ref: number; label?: string; click: true }
  | { ref: number; label?: string; value: string | boolean };

const MAX_TEXT = 4_000;
const MAX_CONTROLS = 200;
const RERENDER_WAIT_MS = 100;

const SHOWN_DIALOG_SELECTOR = "[role='dialog'].modal.in";
const CONTROL_SELECTOR = "button, a[href], a[role='button'], input, select, textarea";

function cleanText(text: string | null | undefined): string {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

function openDialogElements(): HTMLElement[] {
  if (typeof document === "undefined") {
    return [];
  }
  return [...document.querySelectorAll<HTMLElement>(SHOWN_DIALOG_SELECTOR)];
}

function controlElements(dialog: HTMLElement): HTMLElement[] {
  return [...dialog.querySelectorAll<HTMLElement>(CONTROL_SELECTOR)].filter(
    (el) => !(el instanceof HTMLInputElement && el.type === "hidden"),
  );
}

function labelFor(el: HTMLElement): string {
  const fromLabel =
    el.closest("label")?.textContent ??
    (el.id
      ? el.ownerDocument.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.textContent
      : null);
  const isField =
    el instanceof HTMLInputElement ||
    el instanceof HTMLSelectElement ||
    el instanceof HTMLTextAreaElement;
  return (
    cleanText(isField ? fromLabel : el.textContent) ||
    cleanText(el.getAttribute("aria-label")) ||
    cleanText(el.getAttribute("title")) ||
    cleanText(el.getAttribute("placeholder")) ||
    cleanText(el.getAttribute("name"))
  );
}

function describeControl(el: HTMLElement, ref: number): UiControl {
  const base = { ref, label: labelFor(el), ...(el.id ? { id: el.id } : {}) };
  if (el instanceof HTMLSelectElement) {
    return {
      ...base,
      kind: "select",
      value: el.value,
      disabled: el.disabled,
      options: [...el.options].map((o) => ({ value: o.value, label: cleanText(o.textContent) })),
    };
  }
  if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
    return {
      ...base,
      kind: el.type,
      checked: el.checked,
      disabled: el.disabled,
      ...(el.name ? { name: el.name } : {}),
    };
  }
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    return { ...base, kind: "text", value: el.value, disabled: el.disabled };
  }
  if (el instanceof HTMLButtonElement) {
    return { ...base, kind: "button", disabled: el.disabled };
  }
  return { ...base, kind: "link" };
}

function describeDialog(el: HTMLElement, ref: number): UiDialog {
  const controls = controlElements(el);
  const shown = controls.slice(0, MAX_CONTROLS);
  return {
    ref,
    ...(el.id ? { id: el.id } : {}),
    title: cleanText(el.querySelector(".modal-title")?.textContent),
    text: cleanText((el.querySelector(".modal-body") ?? el).textContent).slice(0, MAX_TEXT),
    controls: shown.map((c, i) => describeControl(c, i)),
    ...(controls.length > shown.length
      ? { truncatedControls: controls.length - shown.length }
      : {}),
  };
}

/** The modal dialogs Vortex is showing right now, oldest first. */
export function listUiDialogs(): UiDialog[] {
  return openDialogElements().map((el, i) => describeDialog(el, i));
}

/** The open dialog elements, for spotting new ones (see newUiDialogs). */
export function snapshotUiDialogs(): Set<HTMLElement> {
  return new Set(openDialogElements());
}

/** Dialogs open now that weren't in `before`. */
export function newUiDialogs(before: Set<HTMLElement>): UiDialog[] {
  return openDialogElements()
    .map((el, i) => ({ el, i }))
    .filter(({ el }) => !before.has(el))
    .map(({ el, i }) => describeDialog(el, i));
}

// React tracks an input's value through its own instance setter, so a plain assignment
// is invisible to it; the prototype's setter plus a bubbling event is what a real edit does.
function setNativeValue(
  el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement,
  value: string,
) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")?.set;
  if (setter === undefined) {
    el.value = value;
  } else {
    setter.call(el, value);
  }
  el.dispatchEvent(
    new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }),
  );
}

function applyStep(el: HTMLElement, step: UiDialogStep): void {
  if ((el as HTMLButtonElement).disabled) {
    throw new Error(`Control ${step.ref} ("${labelFor(el)}") is disabled.`);
  }
  if ("click" in step) {
    el.click();
    return;
  }
  const { value } = step;
  if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
    if (typeof value !== "boolean") {
      throw new Error(`Control ${step.ref} is a ${el.type}; pass value: true or false.`);
    }
    if (el.checked !== value) {
      el.click();
    }
    return;
  }
  if (
    el instanceof HTMLSelectElement ||
    el instanceof HTMLInputElement ||
    el instanceof HTMLTextAreaElement
  ) {
    if (typeof value !== "string") {
      throw new Error(`Control ${step.ref} takes a string value.`);
    }
    if (el instanceof HTMLSelectElement && ![...el.options].some((o) => o.value === value)) {
      throw new Error(
        `"${value}" isn't an option of control ${step.ref}: ` +
          [...el.options].map((o) => o.value).join(", "),
      );
    }
    setNativeValue(el, value);
    return;
  }
  throw new Error(`Control ${step.ref} ("${labelFor(el)}") can only be clicked.`);
}

/**
 * Clicks and fills controls of one open dialog, in order, then returns the dialogs open
 * afterwards. Each step's ref is looked up again right before it runs, and `label`, when
 * given, must match the control's label, so a dialog that changed since listUiDialogs
 * fails instead of getting the wrong click.
 */
export async function actOnUiDialog(
  dialogRef: number,
  steps: UiDialogStep[],
  expectedTitle?: string,
): Promise<UiDialog[]> {
  for (const step of steps) {
    const dialog = openDialogElements()[dialogRef];
    if (dialog === undefined) {
      throw new Error(`No open dialog ${dialogRef} (it may have closed); see list_ui_dialogs.`);
    }
    if (expectedTitle !== undefined) {
      const title = cleanText(dialog.querySelector(".modal-title")?.textContent);
      if (title !== expectedTitle) {
        throw new Error(`Dialog ${dialogRef} is now "${title}", not "${expectedTitle}".`);
      }
    }
    const el = controlElements(dialog)[step.ref];
    if (el === undefined) {
      throw new Error(`Dialog ${dialogRef} has no control ${step.ref}; see list_ui_dialogs.`);
    }
    if (step.label !== undefined && labelFor(el) !== step.label) {
      throw new Error(
        `Control ${step.ref} is now "${labelFor(el)}", not "${step.label}"; see list_ui_dialogs.`,
      );
    }
    applyStep(el, step);
    await new Promise((resolve) => setTimeout(resolve, RERENDER_WAIT_MS));
  }
  return listUiDialogs();
}
