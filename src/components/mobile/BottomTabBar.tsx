/**
 * Native iOS-style bottom tab bar shown on `compact` viewports
 * (iPhone Portrait, iPad Slide Over 320px, iPad Split View 1/3).
 */
import { Compass, Home, Library, Search, Users, type LucideIcon } from "lucide-react";
import { useRoom } from "../../stores/room";
import { useUI, type ViewName } from "../../stores/ui";

interface TabDef {
  id: "home" | "explore" | "search" | "library" | "room";
  label: string;
  icon: LucideIcon;
  matches: (view: ViewName) => boolean;
}

const TABS: TabDef[] = [
  {
    id: "home",
    label: "Home",
    icon: Home,
    matches: (v) => v === "home",
  },
  {
    id: "explore",
    label: "Explore",
    icon: Compass,
    matches: (v) => v === "explore" || v === "mood" || v === "podcasts" || v === "podcast",
  },
  {
    id: "search",
    label: "Search",
    icon: Search,
    matches: (v) => v === "search",
  },
  {
    id: "library",
    label: "Library",
    icon: Library,
    matches: (v) =>
      v === "library" ||
      v === "playlists" ||
      v === "playlist" ||
      v === "folder" ||
      v === "downloads" ||
      v === "local" ||
      v === "replay" ||
      v === "space" ||
      v === "spotify" ||
      v === "apple" ||
      v === "import" ||
      v === "ytplaylist" ||
      v === "album" ||
      v === "artist",
  },
  {
    id: "room",
    label: "Rooms",
    icon: Users,
    matches: (v) => v === "room",
  },
];

export function BottomTabBar() {
  const viewName = useUI((s) => s.view.name);
  const navigate = useUI((s) => s.navigate);
  const roomView = useRoom((s) => s.view);
  const sittingOut = useRoom((s) => s.sittingOut);
  const unreadChat = useRoom((s) => s.unreadChatCount);
  const inRoom = !!roomView.state;

  const roomDotClass =
    roomView.connectionState === "offline"
      ? "bg-status-danger"
      : roomView.connectionState === "reconnecting" ||
          roomView.connectionState === "connecting" ||
          sittingOut
        ? "bg-status-warn"
        : "bg-status-live";

  return (
    <nav
      aria-label="Primary navigation"
      className="shrink-0 z-player bg-base/[0.92] backdrop-blur-xl border-t border-white/[0.08]"
      style={{
        paddingBottom: "var(--safe-bottom)",
        paddingLeft: "var(--safe-left)",
        paddingRight: "var(--safe-right)",
      }}
    >
      <div className="flex items-stretch h-[56px] px-1">
        {TABS.map((tab) => {
          const active = tab.matches(viewName);
          const Icon = tab.icon;
          const isRoom = tab.id === "room";
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => navigate({ name: tab.id })}
              aria-current={active ? "page" : undefined}
              className={`relative flex-1 min-w-0 min-h-[44px] flex flex-col items-center justify-center gap-0.5 rounded-xl transition-colors active:scale-95 ${
                active ? "text-ink-hi" : "text-ink-dim"
              }`}
            >
              <span className="relative">
                <Icon className="w-[21px] h-[21px]" strokeWidth={active ? 2.4 : 1.9} />
                {isRoom && inRoom && (
                  <span
                    className={`absolute -top-0.5 -right-1.5 w-2 h-2 rounded-full ring-2 ring-base ${roomDotClass}`}
                  />
                )}
                {isRoom && unreadChat > 0 && viewName !== "room" && (
                  <span className="sr-only">{unreadChat} unread room messages</span>
                )}
              </span>
              <span className="text-[10.5px] font-medium leading-none truncate max-w-full px-0.5">
                {tab.label}
              </span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}
