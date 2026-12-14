import { mkdirSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { gotoWorkspace } from "../support/helpers/launcher";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import {
  closeSidebarDisplayPreferences,
  expectMobileAgentSidebarVisible,
  openMobileAgentSidebar,
  openSidebarDisplayPage,
} from "../support/helpers/sidebar";
import { waitForSidebarHydration } from "../support/helpers/workspace-ui";

// Set E2E_SIDEBAR_SCREENSHOT_DIR to keep the screenshots; the assertions run either way.
const SCREENSHOT_DIR = process.env.E2E_SIDEBAR_SCREENSHOT_DIR;

async function capture(page: Page, name: string) {
  if (!SCREENSHOT_DIR) return;
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: `${SCREENSHOT_DIR}/${name}.png` });
}

/** The e2e fixture starts Recents folded; the owner's sidebar shows it open. */
async function expandRecents(page: Page) {
  const header = page.getByTestId("sidebar-recents-section-header");
  await expect(header).toBeVisible({ timeout: 30_000 });
  if ((await header.getAttribute("aria-expanded")) === "false") await header.click();
  await expect(header).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator('[data-testid^="sidebar-recent-chat-"]')).toHaveCount(3);
}

async function top(locator: Locator): Promise<number> {
  const box = await locator.boundingBox();
  if (!box) throw new Error("Expected the element to have a box");
  return box.y;
}

/** Each locator sits below the one before it. */
async function expectTopToBottom(locators: Locator[]) {
  for (const locator of locators) await expect(locator).toBeVisible();
  const tops: number[] = [];
  for (const locator of locators) tops.push(await top(locator));
  expect(tops).toEqual([...tops].sort((a, b) => a - b));
}

interface Seeded {
  workspaces: SeededWorkspace[];
  cleanup(): Promise<void>;
}

const SALES = "Sales & Revenue/Sales Operations";
const ENGINEERING = "Engineering/Platform";

/**
 * Three chats that have each been prompted, so Recents has rows: one parked on a plan approval
 * (Needs input), two finished. Two carry the Sales theme, one the Engineering theme, and one is
 * pinned.
 */
async function seedOwnerSidebar(): Promise<Seeded> {
  const workspaces: SeededWorkspace[] = [];
  const cleanup = async () => {
    await Promise.allSettled(workspaces.map((workspace) => workspace.cleanup()));
  };
  try {
    const plans = [
      { prefix: "owner-sidebar-needs-input-", title: "Pricing review", label: SALES, park: true },
      { prefix: "owner-sidebar-finished-a-", title: "Quota report", label: SALES, park: false },
      {
        prefix: "owner-sidebar-finished-b-",
        title: "Deploy pipeline",
        label: ENGINEERING,
        park: false,
      },
    ];
    for (const plan of plans) {
      const workspace = await seedWorkspace({ repoPrefix: plan.prefix, title: plan.title });
      workspaces.push(workspace);
      await workspace.client.setWorkspaceLabel({
        workspaceId: workspace.workspaceId,
        label: { name: plan.label, color: "red" },
        assigned: true,
      });
      const agent = await workspace.client.createAgent({
        provider: "mock",
        cwd: workspace.repoPath,
        workspaceId: workspace.workspaceId,
        title: plan.title,
        modeId: "load-test",
        model: plan.park ? "ten-second-stream" : "e2e-fast-stream",
      });
      await workspace.client.sendAgentMessage(
        agent.id,
        plan.park ? "Emit synthetic plan approval." : "Summarize the report.",
      );
      const settled = await workspace.client.waitForFinish(agent.id, 20_000);
      expect(settled.status).toBe(plan.park ? "permission" : "idle");
    }
    await workspaces[2].client.setWorkspacePinned(workspaces[2].workspaceId, true);
    return { workspaces, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

test.describe("owner sidebar layout", () => {
  test("desktop sidebar lists the nav rows, Pinned, Recents and Workspaces in order", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const seeded = await seedOwnerSidebar();
    try {
      await gotoAppShell(page);
      await waitForSidebarHydration(page);

      await expandRecents(page);
      await capture(page, "1-desktop-default-grouping");
      await expectTopToBottom([
        page.getByTestId("sidebar-global-new-workspace"),
        page.getByTestId("sidebar-sessions"),
        page.getByTestId("sidebar-search"),
        page.getByTestId("sidebar-schedules"),
      ]);
      await expectTopToBottom([
        page.getByTestId("sidebar-schedules"),
        page.getByTestId("sidebar-pinned-section"),
        page.getByTestId("sidebar-recents-section"),
        page.getByTestId("sidebar-workspaces-section-header"),
        page.getByTestId("sidebar-footer"),
      ]);
      await expect(page.getByTestId("sidebar-add-project")).toBeVisible();
      await expect(page.getByTestId("sidebar-settings")).toBeVisible();
      // Title-bar duplicates are gone: each id names exactly one control.
      await expect(page.getByTestId("sidebar-search")).toHaveCount(1);
      await expect(page.getByTestId("sidebar-global-new-workspace")).toHaveCount(1);
      await expect(page.getByTestId("sidebar-schedules")).toHaveCount(1);
      await expect(page.getByTestId("sidebar-display-preferences-menu")).toBeVisible();

      await page.getByTestId("sidebar-sessions").click();
      await expect(page).toHaveURL(/\/sessions/);
    } finally {
      await seeded.cleanup();
    }
  });

  test("Status → Themes nests theme groups in status sections with label chips", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const seeded = await seedOwnerSidebar();
    try {
      await gotoAppShell(page);
      await waitForSidebarHydration(page);

      await openSidebarDisplayPage(page, "sidebar-display-grouping");
      await expect(page.getByTestId("sidebar-grouping-project")).toBeVisible();
      await expect(page.getByTestId("sidebar-grouping-status")).toBeVisible();
      await expect(page.getByTestId("sidebar-grouping-label")).toBeVisible();
      await page.getByTestId("sidebar-grouping-status_label").click();
      await closeSidebarDisplayPreferences(page);

      await expect(page.getByTestId("sidebar-status-group-needs_input")).toBeVisible({
        timeout: 30_000,
      });
      await expect(page.getByTestId("sidebar-status-group-attention")).toBeVisible();
      // Themes sit inside the status sections they belong to.
      await expect(page.locator('[data-testid*=":label:"]').first()).toBeVisible();
      await expandRecents(page);
      await expect(page.getByText("Sales Operations").first()).toBeVisible();
      await capture(page, "2-desktop-status-themes");
    } finally {
      await seeded.cleanup();
    }
  });

  test("compact drawer shows the same sections", async ({ page }) => {
    const seeded = await seedOwnerSidebar();
    try {
      await gotoWorkspace(page, seeded.workspaces[0].workspaceId);
      await page.setViewportSize({ width: 390, height: 844 });
      await openMobileAgentSidebar(page);
      await expectMobileAgentSidebarVisible(page);
      await expandRecents(page);
      await capture(page, "3-compact-drawer");

      await expectTopToBottom([
        page.getByTestId("sidebar-nav-new-workspace"),
        page.getByTestId("sidebar-nav-history"),
        page.getByTestId("sidebar-nav-search"),
        page.getByTestId("sidebar-nav-schedules"),
        page.getByTestId("sidebar-pinned-section"),
        page.getByTestId("sidebar-recents-section"),
        page.getByTestId("sidebar-workspaces-section-header"),
      ]);
      await expect(page.getByTestId("sidebar-settings")).toBeVisible();
    } finally {
      await seeded.cleanup();
    }
  });
});
