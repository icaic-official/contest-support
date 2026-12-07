import { useId } from "react";
import { Bell, BellOff, BellRing } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import {
  type IssueNotificationState,
  useIssueNotifications,
} from "./issueNotifications";

function statusHint(state: IssueNotificationState): string {
  if (state.iosInstallHint) {
    return "Add Minsky to your Home Screen to get alerts while your phone is locked.";
  }
  if (!state.supported) {
    return "This browser does not support notifications.";
  }
  if (state.status === "denied") {
    return "Notifications are blocked in your browser settings.";
  }
  if (state.status === "on") {
    return state.pushSubscribed
      ? "Alerts arrive when a new issue is raised, even while your phone is locked."
      : "Alerts arrive when a new issue is raised.";
  }
  if (state.status === "muted") {
    return "Muted on this device. Turn on to receive new-issue alerts.";
  }
  return "Get a browser notification when a new issue is raised.";
}

function buttonLabel(state: IssueNotificationState): string {
  if (state.status === "denied") return "New issue notifications blocked in browser settings";
  if (state.status === "on") return "New issue notifications on";
  if (state.status === "muted") return "New issue notifications muted";
  return "Enable new issue notifications";
}

/**
 * Compact header button for toggling new-issue browser notifications.
 * Only render for staff members who can claim issues.
 */
export function IssueNotificationButton({
  className,
  withTooltip = true,
}: {
  className?: string;
  withTooltip?: boolean;
}) {
  const notifications = useIssueNotifications();
  if (!notifications.supported) return null;

  const isOn = notifications.status === "on";
  const isDenied = notifications.status === "denied";
  const Icon = isOn ? BellRing : isDenied || notifications.status === "muted" ? BellOff : Bell;
  const label = buttonLabel(notifications);

  const button = (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      aria-label={label}
      aria-pressed={isDenied ? undefined : isOn}
      disabled={notifications.busy || isDenied}
      className={cn(
        "max-lg:size-11",
        isOn && "text-primary",
        className,
      )}
      onClick={() => {
        if (isOn) void notifications.disable();
        else void notifications.enable();
      }}
    >
      <Icon aria-hidden="true" />
    </Button>
  );

  if (!withTooltip) return button;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-xs">
        <p className="font-medium">{label}</p>
        <p className="text-xs opacity-80">{statusHint(notifications)}</p>
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * Preference row with a Switch for Phone Me tab and Desktop Account settings.
 * Only render for staff members who can claim issues.
 */
export function IssueNotificationRow({ className }: { className?: string }) {
  const id = useId();
  const notifications = useIssueNotifications();
  const isOn = notifications.status === "on";
  const disabled =
    notifications.busy || !notifications.supported || notifications.status === "denied";

  return (
    <div className={cn("flex items-start justify-between gap-3", className)}>
      <div className="min-w-0 flex-1">
        <label htmlFor={`${id}-alerts`} className="block text-sm font-medium">
          New issue notifications
        </label>
        <p id={`${id}-alerts-desc`} className="mt-0.5 text-xs text-muted-foreground">
          {notifications.error || statusHint(notifications)}
        </p>
      </div>
      <Switch
        id={`${id}-alerts`}
        checked={isOn}
        disabled={disabled}
        aria-describedby={`${id}-alerts-desc`}
        onCheckedChange={(checked) => {
          if (checked) void notifications.enable();
          else void notifications.disable();
        }}
      />
    </div>
  );
}
