import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { LinxThreadBindingBadge } from "./LinxThreadBindingBadge";

const fixture = vi.hoisted(() => ({
  state: "loading" as "loading" | "bound" | "suite" | "unbound" | "error",
  suiteRole: "lead" as "lead" | "member",
  execution: undefined as "native" | "toolkit" | undefined,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((query: unknown) => ({
    isPending: query !== null && fixture.state === "loading",
    error: query !== null && fixture.state === "error" ? "failed" : null,
    data:
      query !== null && fixture.state === "bound"
        ? {
            expertId: "reviewer",
            expertTitle: "Reviewer",
            expertIcon: null,
            revision: 12,
            contentHash: "b".repeat(64),
            ...(fixture.execution === undefined
              ? {}
              : {
                  execution: {
                    mode: fixture.execution,
                    requestedRuntimeMode: "full-access",
                    effectiveRuntimeMode:
                      fixture.execution === "native" ? "full-access" : "approval-required",
                  },
                }),
          }
        : query !== null && fixture.state === "suite"
          ? {
              expertId: "reviewer",
              expertTitle: "Reviewer",
              expertIcon: null,
              revision: 12,
              contentHash: "b".repeat(64),
              suite: {
                name: "Review team",
                revision: 5,
                role: fixture.suiteRole,
                ...(fixture.suiteRole === "member" ? { memberTitle: "Frozen Reviewer" } : {}),
                icon: null,
              },
              ...(fixture.execution === undefined
                ? {}
                : {
                    execution: {
                      mode: fixture.execution,
                      requestedRuntimeMode: "full-access",
                      effectiveRuntimeMode:
                        fixture.execution === "native" ? "full-access" : "approval-required",
                    },
                  }),
            }
          : null,
  })) as never,
}));

const threadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};

it("keeps one header slot through loading, bound, unbound, and error states", async () => {
  fixture.state = "loading";
  fixture.execution = undefined;
  await using screen = await render(<LinxThreadBindingBadge threadRef={threadRef} />);
  const slot = screen.container.querySelector("[data-linx-binding-slot]")!;
  const width = slot.getBoundingClientRect().width;
  await expect.element(screen.getByText("Loading Expert binding…")).toBeInTheDocument();
  fixture.state = "bound";
  await screen.rerender(<LinxThreadBindingBadge threadRef={threadRef} />);
  await expect.element(screen.getByText("Reviewer")).toBeVisible();
  expect(screen.container.textContent).not.toContain("v12");
  expect(screen.container.textContent).not.toContain("bbbbbbbb");
  expect(slot.getBoundingClientRect().width).toBe(width);
  fixture.state = "unbound";
  await screen.rerender(<LinxThreadBindingBadge threadRef={threadRef} />);
  expect(slot.textContent).toBe("");
  expect(slot.getBoundingClientRect().width).toBe(width);
  fixture.state = "error";
  await screen.rerender(<LinxThreadBindingBadge threadRef={threadRef} />);
  await expect.element(screen.getByText("Expert binding could not be read.")).toBeInTheDocument();
  expect(slot.getBoundingClientRect().width).toBe(width);
});

it("shows the read-only Toolkit state without hiding the Expert name", async () => {
  fixture.state = "bound";
  fixture.execution = "toolkit";
  await using screen = await render(<LinxThreadBindingBadge threadRef={threadRef} />);
  await expect.element(screen.getByText("Reviewer")).toBeVisible();
  await expect.element(screen.getByText("Read-only")).toBeVisible();
  expect(screen.container.querySelector("[data-expert-toolkit-only]")).not.toBeNull();

  fixture.execution = "native";
  await screen.rerender(<LinxThreadBindingBadge threadRef={threadRef} />);
  await expect.element(screen.getByText("Reviewer")).toBeVisible();
  await expect.element(screen.getByText("Read-only")).not.toBeInTheDocument();
});

it("names the Suite in a lead thread and the member expert in a member thread", async () => {
  fixture.state = "suite";
  fixture.suiteRole = "lead";
  await using screen = await render(<LinxThreadBindingBadge threadRef={threadRef} />);
  await expect.element(screen.getByText("Review team")).toBeVisible();
  fixture.suiteRole = "member";
  await screen.rerender(<LinxThreadBindingBadge threadRef={threadRef} />);
  await expect.element(screen.getByText("Frozen Reviewer")).toBeVisible();
  await expect.element(screen.getByText("Review team")).not.toBeInTheDocument();
});

it("only renders a member detail badge for a Suite member", async () => {
  fixture.state = "suite";
  fixture.suiteRole = "member";
  await using screen = await render(<LinxThreadBindingBadge threadRef={threadRef} memberDetail />);
  await expect.element(screen.getByText("Frozen Reviewer")).toBeVisible();
  fixture.state = "bound";
  await screen.rerender(<LinxThreadBindingBadge threadRef={threadRef} memberDetail />);
  expect(screen.container.textContent).toBe("");
});
