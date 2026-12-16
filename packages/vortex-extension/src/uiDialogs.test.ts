// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

import { actOnUiDialog, listUiDialogs, newUiDialogs, snapshotUiDialogs } from "./uiDialogs";

// The markup react-bootstrap 0.33's Modal renders, as Vortex's dialogs use it.
function addDialog(title: string, body: string, footer: string, open = true): HTMLElement {
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  dialog.className = open ? "modal fade in" : "modal fade";
  dialog.innerHTML =
    `<div class="modal-dialog"><div class="modal-content">` +
    `<div class="modal-header"><h4 class="modal-title">${title}</h4></div>` +
    `<div class="modal-body">${body}</div>` +
    `<div class="modal-footer">${footer}</div></div></div>`;
  document.body.appendChild(dialog);
  return dialog;
}

const EXTERNAL_CHANGES_BODY =
  "<p>Files were changed outside Vortex</p>" +
  '<p><a href="#drop">Use mod files</a><a href="#import">Save all changes</a></p>' +
  '<label><input type="checkbox" checked> Remember</label>' +
  '<select id="pick"><option value="newest">Newest</option><option value="drop">Revert</option></select>';

afterEach(() => {
  document.body.innerHTML = "";
});

describe("uiDialogs", () => {
  it("lists open dialogs with their text and controls, skipping ones fading out", () => {
    addDialog("Old", "", "", false);
    addDialog(
      "External Changes",
      EXTERNAL_CHANGES_BODY,
      '<button id="btn-cancel-activation">Cancel</button>' +
        '<button id="btn-confirm-activation">Confirm</button>',
    );

    const dialogs = listUiDialogs();

    expect(dialogs).toHaveLength(1);
    expect(dialogs[0]).toMatchObject({
      ref: 0,
      title: "External Changes",
      text: expect.stringContaining("Files were changed outside Vortex"),
    });
    expect(dialogs[0].controls).toEqual([
      { ref: 0, kind: "link", label: "Use mod files" },
      { ref: 1, kind: "link", label: "Save all changes" },
      { ref: 2, kind: "checkbox", label: "Remember", checked: true, disabled: false },
      {
        ref: 3,
        kind: "select",
        label: "",
        id: "pick",
        value: "newest",
        disabled: false,
        options: [
          { value: "newest", label: "Newest" },
          { value: "drop", label: "Revert" },
        ],
      },
      { ref: 4, kind: "button", label: "Cancel", id: "btn-cancel-activation", disabled: false },
      { ref: 5, kind: "button", label: "Confirm", id: "btn-confirm-activation", disabled: false },
    ]);
  });

  it("clicks, ticks and selects in order, firing the events React listens for", async () => {
    const dialog = addDialog(
      "External Changes",
      EXTERNAL_CHANGES_BODY,
      '<button id="btn-confirm-activation">Confirm</button>',
    );
    const linkClick = vi.fn((e: Event) => e.preventDefault());
    dialog.querySelector('a[href="#import"]')!.addEventListener("click", linkClick);
    const changed = vi.fn();
    dialog.querySelector("select")!.addEventListener("change", changed);
    dialog.querySelector("button")!.addEventListener("click", () => dialog.remove());

    const after = await actOnUiDialog(
      0,
      [
        { ref: 1, label: "Save all changes", click: true },
        { ref: 2, value: false },
        { ref: 3, value: "drop" },
        { ref: 4, label: "Confirm", click: true },
      ],
      "External Changes",
    );

    expect(linkClick).toHaveBeenCalledOnce();
    expect(dialog.querySelector<HTMLInputElement>("input")!.checked).toBe(false);
    expect(dialog.querySelector("select")!.value).toBe("drop");
    expect(changed).toHaveBeenCalledOnce();
    expect(after).toEqual([]);
  });

  it("refuses a step whose control no longer has the expected label", async () => {
    addDialog("Question", "", "<button>Back</button><button>Continue</button>");

    await expect(actOnUiDialog(0, [{ ref: 0, label: "Continue", click: true }])).rejects.toThrow(
      /Control 0 is now "Back", not "Continue"/,
    );
  });

  it("refuses an option the select doesn't have", async () => {
    addDialog("External Changes", EXTERNAL_CHANGES_BODY, "");

    await expect(actOnUiDialog(0, [{ ref: 3, value: "delete" }])).rejects.toThrow(
      /"delete" isn't an option of control 3: newest, drop/,
    );
  });

  it("refuses when the dialog's title changed", async () => {
    addDialog("Confirm deletion", "", "<button>Back</button>");

    await expect(actOnUiDialog(0, [{ ref: 0, click: true }], "External Changes")).rejects.toThrow(
      /Dialog 0 is now "Confirm deletion", not "External Changes"/,
    );
  });

  it("reports only dialogs opened after a snapshot", () => {
    addDialog("Already open", "", "");
    const before = snapshotUiDialogs();
    addDialog("File busy", "", "<button>Retry</button>");

    expect(newUiDialogs(before).map((d) => d.title)).toEqual(["File busy"]);
  });
});
