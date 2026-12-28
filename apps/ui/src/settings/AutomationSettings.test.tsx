import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { findOne, installTestDom } from "../chat/testDom";
import * as http from "../transport/http";
import { TestCapacityField } from "./AutomationSettings";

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
