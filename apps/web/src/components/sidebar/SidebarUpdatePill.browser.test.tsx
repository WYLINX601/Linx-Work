import type { DesktopBridge, DesktopUpdateState } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render, stubGlobal } from "../../../test/render";
import { APP_BASE_NAME } from "../../branding";
import { SidebarUpdatePill } from "./SidebarUpdatePill";
import { SidebarUpdateCapsule } from "./SidebarUpdateCapsule";
import type { UpdateEverythingRow } from "./updateEverything.logic";

const mocks = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    version: 0,
    isElectron: true,
    update: null as DesktopUpdateState | null,
    hasUpdates: false,
    rows: [] as ReadonlyArray<UpdateEverythingRow>,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    notify: () => {
      mocks.version += 1;
      for (const listener of listeners) listener();
    },
  };
});
vi.mock("../../state/desktopUpdate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/desktopUpdate")>()),
  useDesktopUpdateState: (await import("react")).useSyncExternalStore.bind(
    null,
    mocks.subscribe,
    () => mocks.update,
  ),
}));
vi.mock("../../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../env")>()),
  get isElectron() {
    return mocks.isElectron;
  },
}));
vi.mock("./useUpdateEverything", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useUpdateEverything: () => {
      useSyncExternalStore(mocks.subscribe, () => mocks.version);
      return {
        hasUpdates: mocks.hasUpdates,
        summary: "Update everything",
        version: null,
        providerCount: 0,
        rows: mocks.rows,
        machines: [],
        restarts: [],
      };
    },
  };
});

function nightlyUpdate(releaseNotes: DesktopUpdateState["releaseNotes"]): DesktopUpdateState {
  return {
    enabled: true,
    status: "available",
    channel: "nightly",
    currentVersion: "0.0.50-nightly.1",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: "0.0.50-nightly.2",
    downloadedVersion: null,
    releaseNotes,
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

const RELEASE_NOTES: DesktopUpdateState["releaseNotes"] = [
  { version: "0.0.50-nightly.2", items: ["Faster sidebar."], totalItems: 1 },
];

function setup(
  update: DesktopUpdateState | null,
  {
    isElectron = true,
    hasUpdates = false,
    rows = [],
  }: {
    isElectron?: boolean;
    hasUpdates?: boolean;
    rows?: ReadonlyArray<UpdateEverythingRow>;
  } = {},
) {
  mocks.isElectron = isElectron;
  mocks.update = update;
  mocks.hasUpdates = hasUpdates;
  mocks.rows = rows;
}

function publish(update: DesktopUpdateState | null) {
  return act(() => {
    mocks.update = update;
    mocks.notify();
  });
}

const releaseNotes = () => document.querySelector('[aria-label="Update release notes"]');

describe("SidebarUpdatePill release notes", () => {
  it.each(["sidebar-footer", "rail"] as const)(
    "closes %s release notes when they stop applying",
    async (placement) => {
      setup(nightlyUpdate(RELEASE_NOTES));
      await using screen = await render(
        <div className="fixed bottom-2 left-1.5">
          <SidebarUpdatePill placement={placement} />
        </div>,
      );
      await userEvent.tab();
      await vi.waitFor(() => expect(releaseNotes()).not.toBeNull());
      if (placement === "rail") {
        const trigger = screen.container.querySelector("button")!;
        expect(screen.container.querySelector("li")).toBeNull();
        expect(trigger.getBoundingClientRect().width).toBe(36);
        expect(trigger.getBoundingClientRect().height).toBe(36);
        await vi.waitFor(() =>
          expect(releaseNotes()!.getBoundingClientRect().left).toBeGreaterThan(
            trigger.getBoundingClientRect().right,
          ),
        );
      }

      await publish(nightlyUpdate([]));
      await vi.waitFor(() => expect(releaseNotes()).toBeNull());
    },
  );

  it("opens when release notes arrive while the trigger has keyboard focus", async () => {
    setup(nightlyUpdate([]));
    await using _screen = await render(<SidebarUpdatePill />);
    await userEvent.tab();
    expect(releaseNotes()).toBeNull();

    await publish(
      nightlyUpdate([
        {
          version: "0.0.50-nightly.2",
          items: ["**One-time tasks.** Pick a date."],
          totalItems: 1,
          stats: "3 changes from 2 contributors",
          footer: "Plus 2 more bug fixes.",
        },
      ]),
    );
    await expect.element(page.getByText("One-time tasks.", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Plus 2 more bug fixes.")).toBeVisible();
  });
});

describe("SidebarUpdatePill update everything", () => {
  it("does not refocus the update button after a pointer cancel", async () => {
    setup(null, { hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);
    const button = screen.getByRole("button", { name: "Update everything" });
    await userEvent.click(button);
    const cancel = page.getByRole("button", { name: "Cancel" });
    await expect.element(cancel).toBeVisible();

    await userEvent.click(cancel);
    await vi.waitFor(() => expect(document.querySelector('[role="alertdialog"]')).toBeNull());
    expect(document.activeElement).not.toBe(button.element());
  });

  it.each(["sidebar-footer", "rail"] as const)(
    "returns focus to the %s update button after Escape",
    async (placement) => {
      setup(null, { hasUpdates: true });
      await using screen = await render(<SidebarUpdatePill placement={placement} />);
      const button = screen.getByRole("button", { name: "Update everything" });
      await userEvent.click(button);
      await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();

      await userEvent.keyboard("{Escape}");
      await vi.waitFor(() => expect(document.activeElement).toBe(button.element()));
    },
  );

  it("exposes the machines as a table with each value in its column", async () => {
    const label = "DESKTOP-WORKSTATION-UPSTAIRS";
    setup(null, {
      hasUpdates: true,
      rows: [{ environmentId: null, label, app: "this-app", skipped: null, providers: ["Claude"] }],
    });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    const table = page.getByRole("table");
    await expect.element(table.getByRole("columnheader", { name: "Machine" })).toBeVisible();
    await expect.element(table.getByRole("columnheader", { name: APP_BASE_NAME })).toBeVisible();
    await expect.element(table.getByRole("columnheader", { name: "Providers" })).toBeVisible();
    const row = table.getByRole("row", { name: new RegExp(label) });
    await expect.element(row.getByRole("cell", { name: label, exact: true })).toBeVisible();
    await expect.element(row.getByRole("cell", { name: "Claude", exact: true })).toBeVisible();
  });

  it("checks this app too when it has no update on offer", async () => {
    const upToDate: DesktopUpdateState = {
      ...nightlyUpdate([]),
      status: "up-to-date",
      availableVersion: null,
    };
    const checkForUpdate = vi.fn(async () => ({ checked: true, state: upToDate }));
    using _bridge = stubGlobal("desktopBridge", { checkForUpdate });
    setup(upToDate, { hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();
    expect(checkForUpdate).toHaveBeenCalledOnce();
  });

  it("avoids an empty 0-machine table and disables Update when only skipped machines remain", async () => {
    setup(null, {
      hasUpdates: true,
      rows: [
        {
          environmentId: null,
          label: "Remote box",
          app: null,
          skipped: "not connected",
          providers: [],
        },
      ],
    });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    await expect.element(page.getByText("Nothing to update")).toBeVisible();
    await expect.element(page.getByText("1 skipped")).toBeVisible();
    await expect.element(page.getByText("Update 0 machines?")).not.toBeInTheDocument();
    await expect.element(page.getByRole("table")).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Update", exact: true })).toBeDisabled();
  });

  it("still surfaces the update button for remote or provider updates when desktop updates are disabled", async () => {
    const disabled: DesktopUpdateState = {
      ...nightlyUpdate([]),
      enabled: false,
      status: "disabled",
      availableVersion: null,
      message: "Automatic updates on Linux require the AppImage or the .deb package.",
    };
    const checkForUpdate = vi.fn(async () => ({ checked: false, state: disabled }));
    using _bridge = stubGlobal("desktopBridge", { checkForUpdate });
    setup(disabled, { isElectron: true, hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);

    const button = screen.getByRole("button", { name: "Update everything" });
    await expect.element(button).toBeVisible();
    await userEvent.click(button);

    await expect.element(page.getByRole("button", { name: "Cancel" })).toBeVisible();
    expect(checkForUpdate).not.toHaveBeenCalled();
  });
});

it("keeps the rail countdown compact and exposes Later to its right", async () => {
  setup(null);
  const now = 1_800_000_000_000;
  using _now = vi.spyOn(Date, "now").mockReturnValue(now);
  await using screen = await render(
    <div className="fixed bottom-2 left-1.5">
      <SidebarUpdateCapsule
        placement="rail"
        run={{ localVersion: "0.1.23", phase: "countdown", restartAt: now + 15_000, machines: [] }}
        current={[]}
        local={{ status: "waiting" }}
        icon={null}
      />
    </div>,
  );
  const trigger = screen.getByRole("button", { name: "Restart in 15s" });
  expect(trigger.element().getBoundingClientRect().width).toBe(36);
  expect(trigger.element().getBoundingClientRect().height).toBe(36);
  await userEvent.click(trigger);
  const later = page.getByRole("button", { name: "Later", exact: true });
  await expect.element(later).toBeVisible();
  await vi.waitFor(() =>
    expect(later.element().getBoundingClientRect().left).toBeGreaterThan(
      trigger.element().getBoundingClientRect().right,
    ),
  );
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(document.activeElement).toBe(trigger.element()));
});

describe("SidebarUpdatePill manual updates", () => {
  it("opens the Linx-Work GitHub release page instead of downloading on manual-update builds", async () => {
    const openExternal = vi.fn(async () => true);
    const downloadUpdate = vi.fn(async () => {
      throw new Error("downloadUpdate should not be called");
    });
    const previousBridge = window.desktopBridge;
    window.desktopBridge = {
      ...previousBridge,
      openExternal,
      downloadUpdate,
    } as unknown as DesktopBridge;
    try {
      setup({
        ...nightlyUpdate([]),
        channel: "latest",
        currentVersion: "0.1.22",
        availableVersion: "0.1.23",
        manualDownloadOnly: true,
      });
      await using screen = await render(<SidebarUpdatePill />);
      await userEvent.click(
        screen.getByRole("button", { name: "Update 0.1.23 ready to download" }),
      );
      await vi.waitFor(() =>
        expect(openExternal).toHaveBeenCalledWith(
          "https://github.com/WYLINX601/Linx-Work/releases/tag/v0.1.23",
        ),
      );
      expect(downloadUpdate).not.toHaveBeenCalled();
    } finally {
      if (previousBridge === undefined) {
        delete window.desktopBridge;
      } else {
        window.desktopBridge = previousBridge;
      }
    }
  });
});
