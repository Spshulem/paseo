import { router, usePathname } from "expo-router";
import CalendarClock from "lucide-react-native/icons/calendar-clock";
import Plus from "lucide-react-native/icons/plus";
import History from "lucide-react-native/icons/rotate-ccw-clock";
import Search from "lucide-react-native/icons/search";
import { memo, useCallback, useMemo, useRef, type ComponentType } from "react";
import { useTranslation } from "react-i18next";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { SidebarHeaderRow } from "@/components/sidebar/sidebar-header-row";
import { useShortcutKeys } from "@/keyboard";
import { PluginSidebarItem } from "@/plugins/sidebar-items";
import { canCreateWorktreeForProjectKind } from "@/projects/host-projects";
import { selectHostFeature } from "@/runtime/host-features";
import {
  BUILTIN_SIDEBAR_ITEM_IDS,
  builtinSidebarNavLabelKey,
  builtinSidebarNavShortcutAction,
  shownSidebarItems,
  useSidebarArrangement,
  type BuiltinSidebarItemId,
  type SidebarLayout,
} from "@/sidebar-nav";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { useSessionStore } from "@/stores/session-store";
import { selectWorkspace } from "@/stores/session-store-hooks/selectors";
import {
  buildNewWorkspaceRoute,
  buildSchedulesRoute,
  buildSessionsRoute,
} from "@/utils/host-routes";

interface SidebarNavRowProps {
  onBeforeNavigate?: () => void;
}

interface SidebarNavRowsProps extends SidebarNavRowProps {
  /** Style for the group wrapper, which the sidebar owns. */
  style?: StyleProp<ViewStyle>;
}

/** The top-level items the user keeps visible, in display order. */
export function useVisibleSidebarNavItems() {
  const { arrangement } = useSidebarArrangement("wide");
  return useMemo(() => shownSidebarItems(arrangement.header), [arrangement]);
}

/**
 * The wide sidebar's top-level navigation: New workspace, History, Search and Schedules, then plugin items,
 * ordered and filtered by the user's `sidebarNavItems` preference. Renders nothing, not even the
 * group wrapper, when every item is hidden.
 */
export function SidebarNavRows({ style, onBeforeNavigate }: SidebarNavRowsProps) {
  const visibleItems = useVisibleSidebarNavItems();
  const groupRef = useRef<View | null>(null);

  if (visibleItems.length === 0) return null;

  return (
    <View ref={groupRef} collapsable={false} style={style} testID="sidebar-nav-rows">
      {visibleItems.map((item) => {
        if (item.kind === "plugin") {
          return (
            <PluginSidebarItem
              key={item.key}
              group={item.group}
              section="header"
              fallbackAnchorRef={groupRef}
              onBeforeNavigate={onBeforeNavigate}
            />
          );
        }
        const Row = BUILTIN_ROWS[item.id];
        return <Row key={item.key} layout="wide" onBeforeNavigate={onBeforeNavigate} />;
      })}
    </View>
  );
}

interface BuiltinRowProps extends SidebarNavRowProps {
  layout: SidebarLayout;
}

const WIDE_NAV_TEST_IDS: Record<BuiltinSidebarItemId<"header">, string> = {
  "new-workspace": "sidebar-global-new-workspace",
  history: "sidebar-sessions",
  search: "sidebar-search",
  schedules: "sidebar-schedules",
};

function navTestId(id: BuiltinSidebarItemId<"header">, layout: SidebarLayout): string {
  return layout === "compact" ? COMPACT_NAV_TEST_IDS[id] : WIDE_NAV_TEST_IDS[id];
}

const COMPACT_NAV_TEST_IDS: Record<BuiltinSidebarItemId<"header">, string> = {
  "new-workspace": "sidebar-nav-new-workspace",
  history: "sidebar-nav-history",
  search: "sidebar-nav-search",
  schedules: "sidebar-nav-schedules",
};

/**
 * The phone drawer's built-in navigation: the same four rows as the wide sidebar, always shown in
 * their default order. The compact layout owns them as part of its frame, so they are not in
 * Settings › Sidebar; plugin items keep their own group below. Their ids differ from the wide
 * rows' because the floating controls already own `sidebar-search` and the plus launcher owns
 * `sidebar-global-new-workspace`.
 */
export function CompactSidebarNavRows({ style, onBeforeNavigate }: SidebarNavRowsProps) {
  return (
    <View style={style} testID="sidebar-nav-rows">
      {BUILTIN_SIDEBAR_ITEM_IDS.header.map((id) => {
        const Row = BUILTIN_ROWS[id];
        return <Row key={id} layout="compact" onBeforeNavigate={onBeforeNavigate} />;
      })}
    </View>
  );
}

const SidebarNewWorkspaceRow = memo(function SidebarNewWorkspaceRow({
  layout,
  onBeforeNavigate,
}: BuiltinRowProps) {
  const { t } = useTranslation();
  const shortcutKeys = useShortcutKeys(builtinSidebarNavShortcutAction("new-workspace"));
  const handlePress = useOpenNewWorkspace(onBeforeNavigate);
  return (
    <SidebarHeaderRow
      icon={Plus}
      label={t(builtinSidebarNavLabelKey("new-workspace"))}
      onPress={handlePress}
      testID={navTestId("new-workspace", layout)}
      variant="compact"
      shortcutKeys={shortcutKeys}
    />
  );
});

function SidebarHistoryRow({ layout, onBeforeNavigate }: BuiltinRowProps) {
  const { t } = useTranslation();
  const pathname = usePathname();
  const handlePress = useCallback(() => {
    onBeforeNavigate?.();
    router.push(buildSessionsRoute());
  }, [onBeforeNavigate]);

  return (
    <SidebarHeaderRow
      icon={History}
      label={t(builtinSidebarNavLabelKey("history"))}
      onPress={handlePress}
      isActive={pathname.includes("/sessions")}
      testID={navTestId("history", layout)}
      variant="compact"
    />
  );
}

function SidebarSearchRow({ layout }: BuiltinRowProps) {
  const { t } = useTranslation();
  const shortcutKeys = useShortcutKeys(builtinSidebarNavShortcutAction("search"));
  const setCommandCenterOpen = useKeyboardShortcutsStore((state) => state.setCommandCenterOpen);
  const handlePress = useCallback(() => {
    setCommandCenterOpen(true);
  }, [setCommandCenterOpen]);

  return (
    <SidebarHeaderRow
      icon={Search}
      label={t(builtinSidebarNavLabelKey("search"))}
      onPress={handlePress}
      testID={navTestId("search", layout)}
      variant="compact"
      shortcutKeys={shortcutKeys}
    />
  );
}

function SidebarSchedulesRow({ layout, onBeforeNavigate }: BuiltinRowProps) {
  const { t } = useTranslation();
  const pathname = usePathname();
  const handlePress = useCallback(() => {
    onBeforeNavigate?.();
    router.push(buildSchedulesRoute());
  }, [onBeforeNavigate]);

  return (
    <SidebarHeaderRow
      icon={CalendarClock}
      label={t(builtinSidebarNavLabelKey("schedules"))}
      onPress={handlePress}
      isActive={pathname.includes("/schedules")}
      testID={navTestId("schedules", layout)}
      variant="compact"
    />
  );
}

const BUILTIN_ROWS: Record<BuiltinSidebarItemId<"header">, ComponentType<BuiltinRowProps>> = {
  "new-workspace": SidebarNewWorkspaceRow,
  history: SidebarHistoryRow,
  search: SidebarSearchRow,
  schedules: SidebarSchedulesRow,
};

export function resolveOpenNewWorkspaceRoute(
  sessionState: ReturnType<typeof useSessionStore.getState>,
  serverId: string | null,
  workspaceId: string | null,
) {
  if (!serverId) {
    return buildNewWorkspaceRoute();
  }

  const activeWorkspace = selectWorkspace(sessionState, serverId, workspaceId);
  const supportsWorkspaceMultiplicity = selectHostFeature(
    sessionState,
    serverId,
    "workspaceMultiplicity",
  );
  const canUseActiveWorkspaceContext = Boolean(
    activeWorkspace &&
    (supportsWorkspaceMultiplicity || canCreateWorktreeForProjectKind(activeWorkspace.projectKind)),
  );

  return buildNewWorkspaceRoute(
    activeWorkspace && canUseActiveWorkspaceContext
      ? {
          serverId,
          sourceDirectory: activeWorkspace.projectRootPath,
          projectId: activeWorkspace.projectId,
        }
      : { serverId },
  );
}

/** Opens New workspace, in the active workspace's project when its host can make another one. */
export function useOpenNewWorkspace(onBeforeNavigate?: () => void): () => void {
  const activeWorkspaceSelection = useActiveWorkspaceSelection();
  const activeWorkspaceServerId = activeWorkspaceSelection?.serverId ?? null;
  const activeWorkspaceId = activeWorkspaceSelection?.workspaceId ?? null;

  return useCallback(() => {
    onBeforeNavigate?.();
    router.navigate(
      resolveOpenNewWorkspaceRoute(
        useSessionStore.getState(),
        activeWorkspaceServerId,
        activeWorkspaceId,
      ),
    );
  }, [activeWorkspaceId, activeWorkspaceServerId, onBeforeNavigate]);
}
