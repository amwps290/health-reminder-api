import { expect, test, type Locator, type Page } from "@playwright/test";

async function expectNoHorizontalScroll(element: Locator) {
  await expect.poll(() => element.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
}

async function openSecondaryPage(page: Page, label: string) {
  const nav = page.getByRole("navigation", { name: "主导航", exact: true });
  await expect(nav).toBeVisible();
  if (await nav.getByRole("button", { name: /^更多/ }).count()) {
    await nav.getByRole("button", { name: /^更多/ }).click();
    await page.getByRole("dialog", { name: "更多" }).getByRole("link", { name: new RegExp(`^${label}`) }).click();
  } else {
    await nav.getByRole("link", { name: label, exact: true }).click();
  }
}

test("logs in and renders responsive navigation", async ({ page }, testInfo) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "管理端登录" })).toBeVisible();
  await page.getByLabel("管理令牌").fill("local-admin-token-at-least-16");
  await page.getByRole("button", { name: "登录" }).click();
  await expect(page.getByRole("heading", { name: "今日", exact: true })).toBeVisible();

  if (testInfo.project.name === "mobile") {
    await page.setViewportSize({ width: 320, height: 640 });
    await expect(page.locator(".bottom-nav")).toBeVisible();
    await expect(page.locator(".sidebar")).toBeHidden();
    await expect(page.locator(".bottom-nav .bottom-link")).toHaveCount(5);
    const more = page.getByRole("button", { name: /^更多/ });
    await more.click();
    await expect(page.getByRole("dialog", { name: "更多" })).toBeVisible();
    await expectNoHorizontalScroll(page.getByRole("dialog", { name: "更多" }).locator(".modal-body"));
    await page.keyboard.press("Escape");
    await expect(more).toBeFocused();
    await openSecondaryPage(page, "系统");
    await expect(page.getByRole("heading", { name: "系统状态" })).toBeVisible();
    await expect(page.getByRole("dialog", { name: "更多" })).toHaveCount(0);
    await expectNoHorizontalScroll(page.locator("html"));
    await page.getByRole("button", { name: "退出登录" }).click();
    await expect(page.getByRole("heading", { name: "管理端登录" })).toBeVisible();
    return;
  } else {
    await expect(page.locator(".sidebar")).toBeVisible();
    await page.screenshot({ path: `../test-results/${testInfo.project.name}-dashboard.png`, fullPage: true });
    await page.setViewportSize({ width: 768, height: 1024 });
    await openSecondaryPage(page, "系统");
    await expect(page.getByRole("heading", { name: "系统状态" })).toBeVisible();
    await expectNoHorizontalScroll(page.locator("html"));
  }
});

test("shows today's priorities and filters the timeline by reminder type", async ({ page }, testInfo) => {
  if (testInfo.project.name === "mobile") await page.setViewportSize({ width: 320, height: 640 });
  await page.clock.setFixedTime(new Date("2026-10-21T01:30:00.000Z"));
  await page.route("**/api/v1/timeline?*", (route) => route.fulfill({ json: { data: [
    { id: "preview-medication", source_type: "medication", owner_id: "preview-medication", scheduled_at: "2026-10-21T00:00:00.000Z", title: "服药提醒", body: "服药计划示例\n时段说明", status: "sent", adherence_state: "unrecorded", adherence_status: null },
    { id: "preview-injection", source_type: "injection", scheduled_at: "2026-10-21T04:00:00.000Z", title: "注射提醒", body: "注射计划示例\n计划侧别：左侧", status: "pending" },
    { id: "preview-visit", source_type: "event", scheduled_at: "2026-10-21T08:30:00.000Z", title: "复诊提醒", body: "就诊事项示例\n门诊部", status: "pending" },
  ] } }));
  await page.route("**/api/v1/pregnancy", (route) => route.fulfill({ json: { data: {
    configured: true, today: "2026-10-21", currentWeeks: 26, currentDays: 3, calibratedOn: "2026-10-05", dueDate: "2027-01-24", daysUntilDue: 95,
  } } }));
  await page.route("**/api/v1/system/status", (route) => route.fulfill({ json: { data: {
    status: "healthy", statusMessage: "调度与 Bark 最近验证正常", jobs: { pending: 2, retrying: 0, failed: 0, overdue: 0 },
  } } }));
  await page.goto("/");
  await page.getByLabel("管理令牌").fill("local-admin-token-at-least-16");
  await page.getByRole("button", { name: "登录" }).click();
  await expect(page.locator(".next-reminder")).toContainText("12:00 · 注射计划示例");
  const timeline = page.getByRole("region", { name: "今日提醒" });
  const medication = timeline.getByRole("article", { name: "服药提醒" });
  await expect(medication).toContainText("推送已发送");
  await expect(medication).toContainText("执行未记录");
  await expect(medication.getByRole("button", { name: "已服用", exact: true })).toBeVisible();
  await expectNoHorizontalScroll(page.locator("html"));
  await page.screenshot({ path: `../test-results/${testInfo.project.name}-today-overview.png`, fullPage: testInfo.project.name !== "mobile" });
  const filters = timeline.getByRole("group", { name: "按提醒类型筛选" });
  const injection = filters.getByRole("button", { name: /^注射/ });
  await injection.click();
  await expect(injection).toHaveAttribute("aria-pressed", "true");
  await expect(timeline.getByRole("article")).toHaveCount(1);
  await expect(timeline.getByRole("article", { name: "注射提醒" })).toBeVisible();
  await filters.getByRole("button", { name: /^全部/ }).click();
  await expect(timeline.getByRole("article")).toHaveCount(3);
});

test("shows the full notification body and result without sending anything", async ({ page }, testInfo) => {
  if (testInfo.project.name === "mobile") await page.setViewportSize({ width: 320, height: 640 });
  const body = "注射计划示例\n计划侧别：左侧\n" + "长说明无分隔符".repeat(35);
  const failedCode = "BARK_REJECTED_502";
  const pushRequests: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && /\/notifications\/test|\/notification-jobs\/.*\/retry/.test(request.url())) pushRequests.push(request.url());
  });
  await page.route("**/api/v1/deliveries?*", (route) => route.fulfill({ json: { data: [
    { id: "delivery-success-example", job_id: "delivery-job-injection", attempted_at: "2026-10-21T12:02:15.000Z",
      scheduled_at: "2026-10-21T12:00:00.000Z", source_type: "injection", title: "注射提醒", body,
      success: 1, job_status: "sent", http_status: 200, provider_code: 200, error_code: null, attempts: 1, can_retry: 0 },
    { id: "delivery-failure-example", job_id: "delivery-job-event", attempted_at: "2026-10-21T11:05:00.000Z",
      scheduled_at: "2026-10-21T11:00:00.000Z", source_type: "event", title: "复诊提醒", body: "复诊通知示例\n请携带相关记录",
      success: 0, job_status: "failed", http_status: 502, provider_code: null, error_code: failedCode, attempts: 4, can_retry: 1 },
  ] } }));
  await page.goto("/system");
  await page.getByLabel("管理令牌").fill("local-admin-token-at-least-16");
  await page.getByRole("button", { name: "登录" }).click();
  const deliveries = page.getByRole("region", { name: "最近投递" });
  const sent = deliveries.locator(".delivery-row").filter({ hasText: "注射提醒" });
  const summary = sent.locator("summary");
  await expect(summary).toContainText("注射计划示例");
  await expect(summary).toContainText("Bark 已接受");
  await expect(sent.locator(".delivery-message")).not.toBeVisible();
  await summary.click();
  await expect(sent.locator(".delivery-message")).toBeVisible();
  expect(await sent.locator(".delivery-message p").textContent()).toBe(body);
  await expect(sent.locator(".delivery-message p")).toHaveCSS("white-space", "pre-wrap");
  await expect(sent.locator(".delivery-details time")).toHaveCount(2);
  await expect(sent.locator(".delivery-facts")).toContainText("Bark 返回码200");
  await expectNoHorizontalScroll(page.locator("html"));
  await summary.click();
  await expect(sent.locator(".delivery-message")).not.toBeVisible();

  const failed = deliveries.locator(".delivery-row").filter({ hasText: "复诊提醒" });
  await failed.locator("summary").click();
  await expect(failed.locator(".delivery-facts")).toContainText(failedCode);
  await expect(failed.getByRole("button", { name: "重新发送" })).toBeVisible();
  expect(pushRequests).toEqual([]);
});

test("creates and removes a medication plan", async ({ page }, testInfo) => {
  if (testInfo.project.name === "mobile") await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/");
  await page.getByLabel("管理令牌").fill("local-admin-token-at-least-16");
  await page.getByRole("button", { name: "登录" }).click();
  await page.getByRole("link", { name: "服药" }).click();
  await expect(page.getByRole("heading", { name: "服药计划" })).toBeVisible();
  const addButton = page.getByRole("button", { name: "新增" });
  await addButton.click();
  await expect(page.getByRole("button", { name: "测试通知" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "新增服药计划" })).toHaveCount(0);
  await expect(addButton).toBeFocused();
  await addButton.click();

  const name = `页面测试-${testInfo.project.name}`;
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  await page.getByLabel("名称").fill(name);
  await page.getByLabel("默认单次剂量").fill("1 片");
  await page.getByLabel("服用说明").fill("饭后服用");
  await page.locator(".modal-backdrop").click({ position: { x: 4, y: 4 } });
  await expect(page.getByRole("dialog", { name: "新增服药计划" })).toBeVisible();
  await page.getByLabel("开始日期").fill(tomorrow);
  await page.getByLabel("服药周期").selectOption("interval_days");
  await page.getByLabel("间隔天数").fill("3");
  await page.getByRole("button", { name: "服用时间 1", exact: true }).click();
  await page.getByRole("button", { name: "09" }).click();
  await page.getByRole("button", { name: "30" }).click();
  await page.getByRole("button", { name: "完成" }).click();
  await page.getByLabel("服用时间 1 的剂量").fill("2 片");
  await page.getByRole("button", { name: "保存" }).click();
  const card = page.getByRole("article").filter({ hasText: name });
  await expect(card.getByRole("heading", { name })).toBeVisible();
  await expect(card).toContainText("每隔 3 天");
  await expect(card).toContainText("09:30 2 片");
  await expectNoHorizontalScroll(page.locator("html"));

  await card.getByRole("button", { name: "服用记录" }).click();
  const recordDialog = page.getByRole("dialog", { name: `${name} · 服用记录` });
  await recordDialog.getByRole("button", { name: "保存记录" }).click();
  await expect(recordDialog).toContainText("服用记录已保存");
  await expect(recordDialog).toContainText("已服用");
  await recordDialog.locator("form").getByRole("button", { name: "关闭", exact: true }).click();
  await page.screenshot({ path: `../test-results/${testInfo.project.name}-medications.png`, fullPage: true });

  page.once("dialog", (dialog) => dialog.accept());
  await card.getByRole("button", { name: "删除" }).click();
  await expect(page.getByRole("heading", { name })).toHaveCount(0);
});

test("creates an alternating injection plan", async ({ page }, testInfo) => {
  await page.goto("/");
  await page.getByLabel("管理令牌").fill("local-admin-token-at-least-16");
  await page.getByRole("button", { name: "登录" }).click();
  await page.getByRole("link", { name: "注射" }).click();
  await expect(page.getByRole("heading", { name: "注射计划" })).toBeVisible();
  if (testInfo.project.name === "mobile") await page.setViewportSize({ width: 320, height: 640 });
  await page.getByRole("button", { name: "新增计划" }).click();
  const planDialog = page.getByRole("dialog", { name: "新增注射计划" });
  await expect(planDialog.getByRole("button", { name: "测试通知" })).toBeVisible();
  await expectNoHorizontalScroll(planDialog.locator(".modal-body"));

  const name = `注射测试-${testInfo.project.name}-${"长名称".repeat(12)}`;
  const tomorrow = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" })
    .format(new Date(Date.now() + 86_400_000));
  await page.getByLabel("名称").fill(name);
  await page.getByLabel("单次剂量").fill("1 支");
  await page.getByLabel("开始日期").fill(tomorrow);
  await page.getByLabel("注射间隔（天）").fill("3");
  await page.getByLabel("注射时间").fill("20:00");
  await page.getByRole("button", { name: "右侧" }).click();
  await page.getByRole("button", { name: "保存" }).click();

  const card = page.getByRole("article").filter({ hasText: name });
  await expect(card.getByRole("heading", { name })).toBeVisible();
  await expect(card).toContainText("每隔 3 天");
  await expect(card.locator(".injection-next")).toContainText(`${tomorrow} 20:00 · 右侧`);
  await expectNoHorizontalScroll(page.locator("html"));

  await card.getByRole("button", { name: "执行记录" }).click();
  const recordDialog = page.getByRole("dialog", { name: `${name} · 执行记录` });
  await expectNoHorizontalScroll(recordDialog.locator(".modal-body"));
  await expect(recordDialog.getByRole("button", { name: "右侧" })).toHaveAttribute("aria-pressed", "false");
  await recordDialog.getByRole("button", { name: "保存记录" }).click();
  await expect(recordDialog).toContainText("请选择实际注射侧别");
  await recordDialog.getByRole("button", { name: "右侧" }).click();
  await recordDialog.getByLabel("原计划日期").fill(tomorrow);
  await recordDialog.getByRole("button", { name: "保存记录" }).click();
  await expect(recordDialog).toContainText("执行记录已保存");
  await expect(recordDialog.getByText(`${tomorrow} · 已完成 · 右侧`)).toBeVisible();
  await recordDialog.getByRole("button", { name: `编辑 ${tomorrow} 执行记录` }).click();
  const correctedDate = new Date(`${tomorrow}T00:00:00Z`);
  correctedDate.setUTCDate(correctedDate.getUTCDate() + 3);
  const correctedDay = correctedDate.toISOString().slice(0, 10);
  await recordDialog.getByLabel("原计划日期").fill(correctedDay);
  await recordDialog.getByRole("button", { name: "保存记录" }).click();
  await expect(recordDialog.getByText(`${correctedDay} · 已完成 · 右侧`)).toBeVisible();
  await expect(recordDialog.getByText(`${tomorrow} · 已完成 · 右侧`)).toHaveCount(0);
  await recordDialog.locator("form").getByRole("button", { name: "关闭", exact: true }).click();
  await expect(card.locator(".injection-next")).toContainText("20:00 · 左侧");

  page.once("dialog", (dialog) => dialog.accept());
  await card.getByRole("button", { name: "删除" }).click();
  await expect(page.getByRole("heading", { name })).toHaveCount(0);
});

test("records pregnancy weight and renders the growth curve", async ({ page }, testInfo) => {
  await page.goto("/");
  await page.getByLabel("管理令牌").fill("local-admin-token-at-least-16");
  await page.getByRole("button", { name: "登录" }).click();
  await openSecondaryPage(page, "体重");
  await expect(page.getByRole("heading", { name: "体重记录" })).toBeVisible();

  const projectOffset = testInfo.project.name === "mobile" ? 32 : 30;
  const dates = [projectOffset, projectOffset - 1].map((offset) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10));
  for (const date of dates) {
    const existing = page.locator(`.weight-record-row:has(time[datetime="${date}"])`);
    if (await existing.count()) {
      page.once("dialog", (dialog) => dialog.accept());
      await existing.getByRole("button", { name: `删除 ${date} 体重` }).click();
      await expect(existing).toHaveCount(0);
    }
  }

  for (const [index, date] of dates.entries()) {
    await page.getByRole("button", { name: "记录体重" }).click();
    const dialog = page.getByRole("dialog", { name: "记录体重" });
    await dialog.getByLabel("测量日期").fill(date);
    await dialog.getByLabel("体重（kg）").fill(index === 0 ? "62.4" : "63.1");
    await dialog.getByLabel("备注").fill(index === 0 ? "晨起空腹" : "产检测量");
    await dialog.getByRole("button", { name: "保存" }).click();
  }

  await expect(page.getByRole("img", { name: "孕期体重增长折线图" })).toBeVisible();
  await expect(page.locator(`time[datetime="${dates[1]}"]`)).toBeVisible();
  await expect(page.locator(".weight-summary")).toContainText("+0.7 kg");
  await page.screenshot({ path: `../test-results/${testInfo.project.name}-weights.png`, fullPage: true });

  for (const date of [...dates].reverse()) {
    const row = page.locator(`.weight-record-row:has(time[datetime="${date}"])`);
    page.once("dialog", (dialog) => dialog.accept());
    await row.getByRole("button", { name: `删除 ${date} 体重` }).click();
    await expect(row).toHaveCount(0);
  }
});

test("creates and removes a visit question", async ({ page }, testInfo) => {
  await page.goto("/");
  await page.getByLabel("管理令牌").fill("local-admin-token-at-least-16");
  await page.getByRole("button", { name: "登录" }).click();
  await openSecondaryPage(page, "医嘱");
  await expect(page.getByRole("heading", { name: "医嘱与问题" })).toBeVisible();
  await page.getByRole("tab", { name: "就诊问题" }).click();
  await page.getByRole("button", { name: "新增" }).click();

  const content = `页面问题测试-${testInfo.project.name}`;
  const dialog = page.getByRole("dialog", { name: "新增问题" });
  await dialog.getByRole("textbox", { name: "问题" }).fill(content);
  await dialog.getByRole("textbox", { name: "回答记录" }).fill("医生回复后记录在这里");
  await page.getByRole("button", { name: "保存" }).click();
  await expect(page.getByRole("heading", { name: content })).toBeVisible();

  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("article").filter({ hasText: content }).getByRole("button", { name: "删除" }).click();
  await expect(page.getByRole("heading", { name: content })).toHaveCount(0);
});
