import { expect, test } from "./support/localWorker";

test("volunteers can enable browser notifications and receive alerts for newly raised issues", async ({
  page,
  local,
}) => {
  await page.addInitScript(() => {
    let permission: NotificationPermission = "default";
    const shown: Array<{ title: string; body?: string | undefined; tag?: string | undefined }> = [];
    const instances: Array<{ onclick: (() => void) | null; close: () => void }> = [];

    class FakeNotification {
      static get permission() {
        return permission;
      }
      static async requestPermission() {
        permission = "granted";
        return permission;
      }
      onclick: (() => void) | null = null;
      constructor(title: string, options?: NotificationOptions) {
        shown.push({ title, body: options?.body, tag: options?.tag });
        instances.push(this);
      }
      close() {}
    }

    Object.defineProperty(window, "Notification", {
      value: FakeNotification,
      configurable: true,
    });
    // Force in-tab notification path in this browser test (no real FCM/APNs push service).
    Object.defineProperty(window, "PushManager", {
      value: undefined,
      configurable: true,
    });
    Object.defineProperty(window, "__shownNotifications", { value: shown });
    Object.defineProperty(window, "__clickLastNotification", {
      value: () => {
        const last = instances[instances.length - 1];
        last?.onclick?.();
      },
    });
  });

  await page.goto("/sign-in");
  await page.getByLabel("Username", { exact: true }).fill("volunteer");
  await page.getByLabel("Password", { exact: true }).fill(crypto.randomUUID());
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  const toggle = page.getByRole("button", { name: "Enable new issue notifications" });
  await expect(toggle).toBeVisible();
  await toggle.click();
  await expect(page.getByRole("button", { name: "New issue notifications on" })).toBeVisible();

  // Raise a new issue as a contestant.
  await local.act(local.users.contestant, {
    type: "submit",
    category: "Devices",
    description: "Monitor flickers every few seconds",
  });
  local.notify();

  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              __shownNotifications: Array<{ title: string; body?: string; tag?: string }>;
            }
          ).__shownNotifications,
      ),
    )
    .toEqual([
      expect.objectContaining({
        title: expect.stringContaining("New issue ISS-"),
        body: expect.stringContaining("Monitor flickers every few seconds"),
      }),
    ]);

  // Clicking the notification opens the raised issue.
  await page.evaluate(() =>
    (window as unknown as { __clickLastNotification(): void }).__clickLastNotification(),
  );
  await expect(page.getByText("Monitor flickers every few seconds").first()).toBeVisible();
});

test("people who cannot claim tickets do not see the notification toggle or get notified", async ({
  page,
  local,
}) => {
  await page.addInitScript(() => {
    const shown: Array<{ title: string }> = [];
    class FakeNotification {
      static permission: NotificationPermission = "granted";
      static async requestPermission() {
        return "granted" as const;
      }
      constructor(title: string) {
        shown.push({ title });
      }
      close() {}
    }
    Object.defineProperty(window, "Notification", { value: FakeNotification, configurable: true });
    Object.defineProperty(window, "PushManager", { value: undefined, configurable: true });
    Object.defineProperty(window, "__shownNotifications", { value: shown });
  });

  // Admin without volunteer/specialist role cannot claim.
  await page.goto("/sign-in");
  await page.getByLabel("Username", { exact: true }).fill("admin");
  await page.getByLabel("Password", { exact: true }).fill(crypto.randomUUID());
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /new issue notifications/i })).toHaveCount(0);

  await local.act(local.users.contestant, {
    type: "submit",
    category: "Devices",
    description: "Admin-only should not get a claim notification",
  });
  local.notify();
  await expect(page.getByText("Admin-only should not get a claim notification")).toBeVisible();

  const shown = await page.evaluate(
    () => (window as unknown as { __shownNotifications: Array<{ title: string }> }).__shownNotifications,
  );
  expect(shown).toEqual([]);
});

test("phone layout shows the notification button in the header and switch in the Me tab", async ({
  page,
  local,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    let permission: NotificationPermission = "default";
    class FakeNotification {
      static get permission() {
        return permission;
      }
      static async requestPermission() {
        permission = "granted";
        return permission;
      }
      close() {}
    }
    Object.defineProperty(window, "Notification", { value: FakeNotification, configurable: true });
    Object.defineProperty(window, "PushManager", { value: undefined, configurable: true });
  });

  await page.goto("/sign-in");
  await page.getByLabel("Username", { exact: true }).fill("volunteer");
  await page.getByLabel("Password", { exact: true }).fill(crypto.randomUUID());
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("button", { name: "Enable new issue notifications" })).toBeVisible();

  await page.getByRole("button", { name: "Me" }).click();
  const toggle = page.getByRole("switch", { name: "New issue notifications" });
  await expect(toggle).toBeVisible();
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();
  void local;
});
