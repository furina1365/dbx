// @vitest-environment happy-dom
import { test, expect, onTestFinished, vi } from "vitest";
import { createApp, nextTick } from "vue";
import OracleDialog from "@/components/objects/OracleDatabaseLinksDialog.vue";
const preview = vi.hoisted(() => vi.fn<(_request: { sql: string; execute: () => Promise<unknown> }) => Promise<unknown>>());
const batch = vi.hoisted(() => vi.fn());
const query = vi.hoisted(() => vi.fn(async (_id: string, _db: string, _sql: string) => ({ rows: [["DEMO"]] })));
const listLinks = vi.hoisted(() =>
  vi.fn(async () => [
    { name: "EXAMPLE", owner: "DEMO", host: "demo", username: "DEMO", created: "2026-12-31 12:00:00" },
    { name: "QUOTED", owner: "PUBLIC", host: "demo", username: "MixedCase", created: "2026-12-31 12:00:01" },
  ]),
);
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (x: string, args?: { privilege?: string }) => (args?.privilege ? `${x} ${args.privilege}` : x) }) }));
vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({
    getConfig: () => ({ db_type: "oracle" }),
    listOracleDatabaseLinks: listLinks,
  }),
}));
vi.mock("@/lib/backend/api", () => ({ executeQuery: query, executeOracleSessionBatch: batch }));
vi.mock("@/lib/database/jdbcDialect", () => ({ effectiveDatabaseTypeForConnection: () => "oracle" }));
vi.mock("@/lib/database/productionExecutionGuard", () => ({
  executeWithProductionSqlGuard: preview,
}));
vi.mock("@/components/ui/button", () => ({ Button: "button" }));
vi.mock("@/components/ui/input", async () => {
  const { h, defineComponent } = await import("vue");
  return {
    Input: defineComponent({
      props: ["modelValue"],
      emits: ["update:modelValue"],
      setup(p, { emit }) {
        return () => h("input", { value: p.modelValue, onInput: (e: Event) => emit("update:modelValue", (e.target as HTMLInputElement).value) });
      },
    }),
  };
});
vi.mock("@/components/ui/dialog", () => ({
  Dialog: { emits: ["update:open"], template: `<div><button data-close @click="$emit('update:open',false)"></button><slot /></div>` },
  DialogContent: { props: ["showCloseButton"], emits: ["interact-outside", "escape-key-down"], template: `<section :data-closable="showCloseButton" @keydown="$emit('escape-key-down',$event)" @pointerdown="$emit('interact-outside',$event)"><slot /></section>` },
  DialogHeader: "div",
  DialogTitle: "div",
}));
test.each([
  [0, "DEMO", '"DEMO"'],
  [1, '"MixedCase"', '"MixedCase"'],
] as const)("#18278 keeps drafts until cancel and preserves the Oracle username when copying row %i", async (row, user, quoted) => {
  preview.mockClear();
  const el = document.createElement("div");
  document.body.appendChild(el);
  const close = vi.fn();
  const app = createApp(OracleDialog, { "onUpdate:open": close, open: true, connectionId: "mock", database: "test" });
  try {
    app.mount(el);
    await vi.waitFor(() => expect(el.querySelector("tbody tr")).toBeTruthy());
    await nextTick();
    const open = () => [...el.querySelectorAll("button")].find((b) => b.textContent === "databaseLinks.create")!.click();
    open();
    await nextTick();
    const field = el.querySelector("form input") as HTMLInputElement;
    field.value = "sample_link";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    expect(field.value).toBe("sample_link");
    const content = el.querySelector("section")!;
    const dismiss = () => el.querySelector<HTMLButtonElement>("[data-close]")!.click();
    expect(content.dataset.closable).toBe("false");
    for (const type of ["keydown", "pointerdown"]) expect(content.dispatchEvent(new Event(type, { cancelable: true }))).toBe(false);
    dismiss();
    expect(close).not.toHaveBeenCalled();
    el.querySelector<HTMLElement>("tbody tr")!.click();
    await nextTick();
    expect(el.querySelector("form input")).toBe(field);
    expect(field.value).toBe("sample_link");
    open();
    await nextTick();
    expect(field.value).toBe("sample_link");
    el.querySelector<HTMLButtonElement>("form button[type=button]")!.click();
    await nextTick();
    expect(content.dataset.closable).toBe("true");
    for (const type of ["keydown", "pointerdown"]) expect(content.dispatchEvent(new Event(type, { cancelable: true }))).toBe(true);
    dismiss();
    expect(close).toHaveBeenCalledExactlyOnceWith(false);
    const selected = el.querySelectorAll<HTMLElement>("tbody tr")[row];
    selected.click();
    await nextTick();
    expect(selected.getAttribute("aria-selected")).toBe("true");
    Array.from(el.querySelectorAll("button"))
      .find((b) => b.textContent === "databaseLinks.copyLink")!
      .click();
    await nextTick();
    const fields = Array.from(el.querySelectorAll<HTMLInputElement>("form input"));
    expect(fields.map((i) => (i.type === "checkbox" ? i.checked : i.value))).toEqual(["", user, "demo", false, ""]);
    fields[0].value = "SAMPLE_LINK";
    fields[4].value = "example";
    for (const field of [fields[0], fields[4]]) field.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await nextTick();
    expect(preview).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sql: `CREATE DATABASE LINK SAMPLE_LINK CONNECT TO ${quoted} IDENTIFIED BY "***" USING 'demo'` }));
    expect(fields[4].value).toBe("example");
  } finally {
    app.unmount();
    el.remove();
  }
});

test.each([
  ["copyLink", "duplicate database link name"],
  ["alter", "Connection closed while sending ORA-01031"],
])("keeps a failed %s error in the form until cancel", async (action, reason) => {
  const el = document.createElement("div");
  const app = createApp(OracleDialog, { open: true, connectionId: "mock", database: "test" });
  try {
    app.mount(el);
    await vi.waitFor(() => expect(el.querySelector("tbody tr")).toBeTruthy());
    const row = el.querySelector<HTMLElement>("tbody tr")!;
    expect(row.textContent).toContain("2026-12-31 12:00:00");
    row.click();
    await nextTick();
    const click = (key: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === key)!.click();
    click(`databaseLinks.${action}`);
    await nextTick();
    for (const field of el.querySelectorAll<HTMLInputElement>("form input")) {
      if (field.type === "password") field.value = "example";
      else if (!field.value) field.value = "EXAMPLE";
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }
    preview.mockRejectedValueOnce(new Error(reason));
    el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(el.querySelector("form [role=alert]")?.textContent).toContain(reason));
    expect(el.textContent).not.toContain("databaseLinks.alterPrivilege");
    click("common.cancel");
    await nextTick();
    expect(el.querySelector("form")).toBeNull();
    expect(el.querySelector("[role=alert]")).toBeNull();
  } finally {
    app.unmount();
  }
});

async function openCredentials(name: string, owner: string) {
  preview.mockClear();
  const el = document.createElement("div");
  const changed = vi.fn();
  const app = createApp(OracleDialog, { open: true, connectionId: "mock", database: "test", name, owner, onChanged: changed });
  onTestFinished(() => app.unmount());
  app.mount(el);
  const button = (key: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === key);
  const submit = () => el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  const fill = (selector: string, value: string) => {
    const field = el.querySelector<HTMLInputElement>(selector)!;
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  };
  await vi.waitFor(() => expect(button("databaseLinks.alter")).toBeTruthy());
  button("databaseLinks.alter")!.click();
  await nextTick();
  fill("form input[type=password]", "test-secret");
  return { el, button, submit, fill, changed };
}

test.each(["Present", "Unknown"])("checks the public privilege for a localized Oracle rejection (%s)", async (status) => {
  const { el, button, submit, changed } = await openCredentials("QUOTED", "PUBLIC");
  preview.mockResolvedValueOnce({
    execution_error: true,
    error: {
      version: 1,
      code: "DBX-JDBC-4001",
      messageKey: "backendErrors.jdbc.sqlFailed",
      messageParams: {},
      source: "jdbc-agent",
      operationOutcome: "unknown",
      origin: { subsystem: "database", adapter: "jdbc-agent" },
      diagnostics: { category: "sql", stage: "execute", vendorCode: 1031 },
      detail: "权限不足",
    },
  });
  if (status === "Present") query.mockResolvedValueOnce({ rows: [["DEMO", "1"]] });
  else query.mockRejectedValueOnce(new Error("dictionary unavailable"));
  submit();
  await vi.waitFor(() => expect(el.textContent).toContain(`databaseLinks.alterPrivilege${status} ALTER PUBLIC DATABASE LINK`));
  expect(el.querySelector("form [role=alert]")?.textContent).toContain("权限不足");
  expect(query).toHaveBeenLastCalledWith("mock", "test", expect.stringContaining("SESSION_PRIVS WHERE PRIVILEGE IN ('ALTER PUBLIC DATABASE LINK')"), "DEMO", undefined, expect.objectContaining({ maxRows: 1 }));
  expect(preview).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sql: expect.stringContaining("ALTER PUBLIC DATABASE LINK QUOTED") }));
  expect(changed).not.toHaveBeenCalled();
  expect(button("databaseLinks.rebuild…")).toBeUndefined();
  button("common.cancel")!.click();
  await nextTick();
  expect(el.querySelector("[role=alert]")).toBeNull();
  expect(el.textContent).not.toContain("databaseLinks.alterPrivilege");
});

test.each(["REPLACEMENT", "REPLACEMENT.EXAMPLE.COM"])("copies only on request after ORA-01031 and never tests the original instead of %s", async (name) => {
  const { el, button, submit, fill } = await openCredentials("EXAMPLE", "DEMO");
  preview.mockRejectedValueOnce(new Error('ORA-01031: insufficient privileges near IDENTIFIED BY "test-secret"'));
  query.mockResolvedValueOnce({ rows: [["DEMO", "0"]] });
  submit();
  await vi.waitFor(() => expect(el.textContent).toContain("databaseLinks.alterPrivilegeMissing ALTER DATABASE LINK"));
  expect(el.querySelector("form [role=alert]")?.textContent).toContain("ORA-01031");
  expect(el.textContent).not.toContain("test-secret");
  button("databaseLinks.copyLink")!.click();
  await nextTick();
  expect(el.querySelector("[role=alert]")).toBeNull();
  expect(el.textContent).not.toContain("databaseLinks.alterPrivilege");
  expect(preview).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sql: expect.stringContaining("ALTER DATABASE LINK EXAMPLE") }));
  const fields = Array.from(el.querySelectorAll<HTMLInputElement>("form input"));
  expect(fields.map((i) => (i.type === "checkbox" ? i.checked : i.value))).toEqual(["", "DEMO", "demo", false, ""]);
  fill("form input", "replacement");
  fill("form input[type=password]", "new-secret");
  const rows = await listLinks();
  const updated = [...rows, { ...rows[0], name }];
  listLinks.mockResolvedValueOnce(updated);
  preview.mockResolvedValueOnce({ rows: [] });
  submit();
  await vi.waitFor(() => expect(el.querySelectorAll("tbody tr")).toHaveLength(3));
  if (name !== "REPLACEMENT") {
    expect(button("databaseLinks.test")).toBeUndefined();
    listLinks.mockResolvedValueOnce(updated);
    button("common.refresh")!.click();
    await nextTick();
    await vi.waitFor(() => expect(button("common.refresh")!.disabled).toBe(false));
    expect(button("databaseLinks.test")).toBeUndefined();
    return;
  }
  preview.mockResolvedValueOnce({ execution_error: true, rows: [["ORA-01017"]] });
  button("databaseLinks.test")!.click();
  await vi.waitFor(() => expect(el.querySelector("[role=alert]")?.textContent).toContain("ORA-01017"));
  expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ sql: "SELECT 1 AS DBX_LINK_OK FROM DUAL@REPLACEMENT" }));
  expect(el.textContent).not.toContain("databaseLinks.testSuccess");
});

test.each(["success", "failed", "blocked"] as const)("guards same-name rebuild after an ALTER rejection (%s)", async (outcome) => {
  batch.mockReset();
  const { el, button, submit, fill, changed } = await openCredentials("QUOTED", "PUBLIC");
  preview.mockRejectedValueOnce(new Error("ORA-01031"));
  query.mockResolvedValueOnce({ rows: [["DEMO", "0", "1"]] });
  submit();
  await vi.waitFor(() => expect(button("databaseLinks.rebuild…")).toBeTruthy());
  expect(preview.mock.calls[0][0].sql).not.toContain("test-secret");
  if (outcome === "blocked") batch.mockRejectedValueOnce(new Error("ORA-31603"));
  else batch.mockResolvedValueOnce({ rows: [] });
  button("databaseLinks.rebuild…")!.click();
  await nextTick();
  await vi.waitFor(() => expect(button("common.cancel")!.disabled).toBe(false));
  const check = batch.mock.lastCall!;
  expect(check[2][0]).toContain("DBMS_METADATA.GET_DDL");
  expect(check[2][0]).not.toContain("EXECUTE IMMEDIATE");
  expect(check[2]).toHaveLength(1);
  batch.mockClear();
  if (outcome === "blocked") {
    await vi.waitFor(() => expect(el.textContent).toContain("databaseLinks.rebuildUnavailable"));
    expect(el.querySelector("pre")).toBeNull();
    return;
  }
  await vi.waitFor(() => expect(el.querySelector("pre")?.textContent).toContain("DROP PUBLIC DATABASE LINK QUOTED"));
  expect(el.textContent).not.toContain("test-secret");
  fill("form input", "OTHER");
  submit();
  expect(preview).toHaveBeenCalledTimes(1);
  fill("form input", "QUOTED");
  preview.mockImplementationOnce(({ execute }) => execute());
  if (outcome === "failed") batch.mockRejectedValueOnce(new Error('failed near IDENTIFIED BY "test-secret"'));
  else batch.mockResolvedValueOnce({ rows: [] });
  submit();
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
  const [drop, create] = batch.mock.calls[0][2];
  expect(drop).toContain("EXECUTE IMMEDIATE 'DROP PUBLIC DATABASE LINK QUOTED'");
  expect(drop).toContain("DROP PUBLIC DATABASE LINK'");
  expect(drop).not.toContain("test-secret");
  expect(create).toBe(`CREATE PUBLIC DATABASE LINK QUOTED CONNECT TO "MixedCase" IDENTIFIED BY "test-secret" USING 'demo'`);
  expect(batch).toHaveBeenCalledExactlyOnceWith("mock", "test", [drop, create], "DEMO");
  expect(preview.mock.calls[1][0].sql).toContain('IDENTIFIED BY "***"');
  expect(el.textContent).not.toContain("test-secret");
  if (outcome === "failed") {
    expect(el.textContent).toContain("databaseLinks.rebuildFailed");
    expect(el.querySelector("pre")?.textContent).toMatch(/^CREATE PUBLIC DATABASE LINK/);
    expect(el.querySelector("form button[type=submit]")).toBeNull();
    submit();
    expect(batch).toHaveBeenCalledTimes(1);
  } else {
    expect(el.textContent).toContain("databaseLinks.saved");
    expect(el.querySelector("form")).toBeNull();
  }
});
