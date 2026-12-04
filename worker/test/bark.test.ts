import { describe, expect, it, vi } from "vitest";
import type { Env } from "../src/core/types";
import { BarkChannel } from "../src/integrations/bark";

describe("BarkChannel", () => {
  it("uses Bark V2 JSON fields and Basic Auth", async () => {
    const logger = { log: vi.fn(), error: vi.fn() };
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({ code: 200, message: "success" }),
    );
    const channel = new BarkChannel(
      {
        BARK_BASE_URL: "https://bark.example.test/",
        BARK_DEVICE_KEY: "device-key",
        BARK_BASIC_AUTH_USER: "user",
        BARK_BASIC_AUTH_PASSWORD: "password",
        BARK_ICON_BASE_URL: "https://health.example.test/",
        BARK_DEBUG: "true",
      } as Env,
      fetcher,
      logger,
    );
    const result = await channel.send({
      title: "服药提醒",
      body: "钙片 1 片",
      group: "health-medication",
      level: "timeSensitive",
    });

    expect(result.success).toBe(true);
    expect(fetcher).toHaveBeenCalledOnce();
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe("https://bark.example.test/push");
    expect(new Headers(init?.headers).get("Authorization")).toBe(`Basic ${btoa("user:password")}`);
    expect(JSON.parse(String(init?.body))).toMatchObject({
      device_key: "device-key",
      title: "服药提醒",
      level: "timeSensitive",
      sound: "healthnotification",
      icon: "https://health.example.test/notification-icons/medication.png",
    });
    expect(logger.log).toHaveBeenCalledTimes(2);
    expect(JSON.parse(logger.log.mock.calls[0]![0])).toMatchObject({
      event: "bark_push_started",
      endpoint: "https://bark.example.test/push",
      method: "POST",
      authConfigured: true,
      group: "health-medication",
      level: "timeSensitive",
      sound: "healthnotification",
      iconConfigured: true,
    });
    expect(JSON.parse(logger.log.mock.calls[1]![0])).toMatchObject({
      event: "bark_push_succeeded",
      httpStatus: 200,
      providerCode: 200,
    });
    expect(logger.log.mock.calls.flat().join(" ")).not.toContain("device-key");
    expect(logger.log.mock.calls.flat().join(" ")).not.toContain("钙片");
    expect(logger.error).not.toHaveBeenCalled();
  });

  it.each([
    ["health-injection", "bell", "injection.png"],
    ["health-event-registration", "calypso", "registration.png"],
    ["health-event-checkup", "chime", "checkup.png"],
    ["health-event-follow_up", "minuet", "follow-up.png"],
    ["health-event-other", "glass", "event.png"],
    ["health-event", "glass", "event.png"],
    ["health-test", "electronic", "test.png"],
  ])("applies the %s notification style", async (group, sound, iconFile) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({ code: 200, message: "success" }),
    );
    const channel = new BarkChannel(
      {
        BARK_BASE_URL: "https://bark.example.test",
        BARK_DEVICE_KEY: "device-key",
        BARK_ICON_BASE_URL: "https://health.example.test/app/",
      } as Env,
      fetcher,
      { log: vi.fn(), error: vi.fn() },
    );

    await channel.send({ title: "提醒", body: "正文", group, level: "timeSensitive" });

    const [, init] = fetcher.mock.calls[0]!;
    expect(JSON.parse(String(init?.body))).toMatchObject({
      sound,
      icon: `https://health.example.test/app/notification-icons/${iconFile}`,
    });
  });

  it("allows a message to override its category style", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({ code: 200, message: "success" }),
    );
    const channel = new BarkChannel(
      {
        BARK_BASE_URL: "https://bark.example.test",
        BARK_DEVICE_KEY: "device-key",
        BARK_ICON_BASE_URL: "https://health.example.test",
      } as Env,
      fetcher,
      { log: vi.fn(), error: vi.fn() },
    );

    await channel.send({
      title: "提醒",
      body: "正文",
      group: "health-medication",
      level: "timeSensitive",
      sound: "noir",
      icon: "https://images.example.test/custom.png",
    });

    const [, init] = fetcher.mock.calls[0]!;
    expect(JSON.parse(String(init?.body))).toMatchObject({
      sound: "noir",
      icon: "https://images.example.test/custom.png",
    });
  });

  it("matches bark-serverless auth and plain-text error behavior", async () => {
    const logger = { log: vi.fn(), error: vi.fn() };
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("I'm a teapot", { status: 418 }),
    );
    const channel = new BarkChannel(
      {
        BARK_BASE_URL: "https://bark.example.test",
        BARK_DEVICE_KEY: "device-key",
        BARK_BASIC_AUTH_USER: "user",
        BARK_BASIC_AUTH_PASSWORD: "",
      } as Env,
      fetcher,
      logger,
    );
    const result = await channel.send({
      title: "服药提醒",
      body: "钙片",
      group: "health-medication",
      level: "timeSensitive",
    });

    const [, init] = fetcher.mock.calls[0]!;
    expect(new Headers(init?.headers).get("Authorization")).toBe(`Basic ${btoa("user:")}`);
    expect(result).toMatchObject({
      success: false,
      httpStatus: 418,
      providerMessage: null,
      errorCode: "BARK_REJECTED_418",
    });
    expect(JSON.parse(logger.error.mock.calls[0]![0])).toMatchObject({
      event: "bark_push_failed",
      phase: "response",
      httpStatus: 418,
      errorCode: "BARK_REJECTED_418",
    });
    expect(logger.error.mock.calls.flat().join(" ")).not.toContain("I'm a teapot");
  });

  it("rejects a proxy maintenance page even when HTTP says 200", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("<html>maintenance</html>"));
    const logger = { log: vi.fn(), error: vi.fn() };
    const channel = new BarkChannel({ BARK_DEVICE_KEY: "fake-key" } as Env, fetcher, logger);
    expect(await channel.send({ title: "test", body: "test", group: "health-test", level: "active" }))
      .toMatchObject({ success: false, errorCode: "BARK_INVALID_RESPONSE", providerMessage: null });
    expect(fetcher.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
    expect(logger.error.mock.calls.flat().join(" ")).not.toContain("maintenance");
  });

  it("uses a Workers-compatible redirect mode without following a redirect", async () => {
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init);
      expect(request.redirect).toBe("manual");
      return new Response(null, { status: 307, headers: { Location: "https://redirect.example.test/push" } });
    });
    const channel = new BarkChannel({ BARK_DEVICE_KEY: "fake-key" } as Env, fetcher, { log: vi.fn(), error: vi.fn() });
    const result = await channel.send({ title: "test", body: "test", group: "health-test", level: "active" });
    expect(result).toMatchObject({ success: false, httpStatus: 307, errorCode: "BARK_REJECTED_307" });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("logs a safe network error classification without exposing notification content", async () => {
    const logger = { log: vi.fn(), error: vi.fn() };
    const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("connect ETIMEDOUT"));
    const channel = new BarkChannel(
      {
        BARK_BASE_URL: "https://bark.example.test",
        BARK_DEVICE_KEY: "secret-device-key",
        BARK_DEBUG: "false",
      } as Env,
      fetcher,
      logger,
    );

    const result = await channel.send({
      title: "私人提醒",
      body: "敏感健康信息",
      group: "health-test",
      level: "active",
    });

    expect(result.errorCode).toBe("BARK_NETWORK_ERROR");
    const failureLog = logger.error.mock.calls[0]![0];
    expect(JSON.parse(failureLog)).toMatchObject({
      event: "bark_push_failed",
      phase: "network",
      endpoint: "https://bark.example.test/push",
      errorCode: "BARK_NETWORK_ERROR",
    });
    expect(failureLog).not.toContain("connect ETIMEDOUT");
    expect(failureLog).not.toContain("secret-device-key");
    expect(failureLog).not.toContain("私人提醒");
    expect(failureLog).not.toContain("敏感健康信息");
    expect(logger.log).not.toHaveBeenCalled();
  });
});
