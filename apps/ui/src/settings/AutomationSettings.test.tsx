import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { AUTOMATION_DEFAULTS } from "../../../../shared/automation-settings.js";
import { findOne, installTestDom } from "../chat/testDom";
import * as http from "../transport/http";
import * as reviewSettings from "../transport/review";
import { AutomationSection, TestCapacityField } from "./AutomationSettings";

it("reads the test limit and only shows a change as saved when the Bridge accepts it", async () => {
  const { doc, container } = installTestDom(new Map());
  const root = createRoot(container as unknown as Element);
  const request = vi.spyOn(http, "requestBridge")
    .mockResolvedValueOnce(Response.json({ limit: 3 }))
    .mockRejectedValueOnce(new Error("Cannot save limit"))
    .mockResolvedValueOnce(Response.json({ limit: 5 }));
  try {
    await act(async () => root.render(<TestCapacityField />));
    const field = findOne(doc.body, node => node.tagName === "INPUT");
    expect(field.value).toBe("3");
    const props = Object.keys(field).find(key => key.startsWith("__reactProps$"))!;
    act(() => (field as unknown as Record<string, { onChange(event: unknown): void }>)[props]!.onChange({ target: { value: "5" } }));
    const form = findOne(doc.body, node => node.tagName === "FORM");
    const submit = () => act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    await submit();
    expect(doc.body.textContent).toContain("Cannot save limit");
    await submit();
    expect(request).toHaveBeenLastCalledWith(expect.stringMatching(/\/test-capacity$/), expect.objectContaining({ method: "POST", body: '{"limit":5}' }));
    expect(doc.body.textContent).not.toContain("Cannot save limit");
    expect(findOne(doc.body, node => node.tagName === "BUTTON").disabled).toBe(true);
  } finally {
    act(() => root.unmount());
    request.mockRestore();
    vi.unstubAllGlobals();
  }
});

it("describes automation in terms of the card at the top of Details, not the old Recommended line", async () => {
  const { doc, container } = installTestDom(new Map());
  const root = createRoot(container as unknown as Element);
  const read = vi.spyOn(reviewSettings, "getReviewSettings").mockResolvedValue({
    rankedModels: [],
    excludeAuthorProvider: true,
    verifyUiByDefault: false,
    instructions: "",
    automation: AUTOMATION_DEFAULTS,
  });
  try {
    await act(async () => { root.render(<AutomationSection />); });
    await act(async () => { await Promise.resolve(); });
    const text = doc.body.textContent ?? "";
    expect(text).toContain("card at the top of a task’s Details");
    expect(text).not.toContain("Recommended");
  } finally {
    act(() => root.unmount());
    read.mockRestore();
    vi.unstubAllGlobals();
  }
});
