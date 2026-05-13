import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "@/test";
import { ApiError } from "@/types";
import type { BundledGenericAdapterCatalogEntry } from "./bundled-generic-adapter-catalog";
import {
  BundledGenericAdapterRuntimeManager,
  resolvePlatformRootFrom,
} from "./bundled-generic-adapter-runtime-manager";

class FakeChildProcess extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  pid: number | undefined;
  kill = vi.fn();
}

const testCatalog = [
  {
    adapterId: "whatsapp",
    displayName: "WhatsApp",
    description: "Run the bundled WhatsApp ChatOps adapter process.",
    launch: {
      kind: "node-process",
      packageRelativePath: "integrations/chatops/baileys-whatsapp",
      entrypointRelativePath: "dist/bot.js",
    },
  },
] satisfies readonly BundledGenericAdapterCatalogEntry[];

const testCatalogWithConnectionPage = [
  {
    adapterId: "whatsapp",
    displayName: "WhatsApp",
    description: "Run the bundled WhatsApp ChatOps adapter process.",
    launch: {
      kind: "node-process",
      packageRelativePath: "integrations/chatops/baileys-whatsapp",
      entrypointRelativePath: "dist/bot.js",
    },
    connectionPage: { port: 3100 },
  },
] satisfies readonly BundledGenericAdapterCatalogEntry[];

const workspaceRootPath = "/workspace/platform";
const prebuiltAdaptersRootPath = "/prebuilt/adapters";
const whatsappPackagePath = path.resolve(
  workspaceRootPath,
  testCatalog[0].launch.packageRelativePath,
);
const prebuiltWhatsappPackagePath = path.resolve(
  prebuiltAdaptersRootPath,
  testCatalog[0].launch.packageRelativePath,
);
const whatsappEntrypointPath = path.resolve(
  whatsappPackagePath,
  testCatalog[0].launch.entrypointRelativePath,
);
const prebuiltWhatsappEntrypointPath = path.resolve(
  prebuiltWhatsappPackagePath,
  testCatalog[0].launch.entrypointRelativePath,
);
const pathEnvKey =
  Object.keys(process.env).find((key) => key.toLowerCase() === "path") ??
  "PATH";

describe("BundledGenericAdapterRuntimeManager", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("resolves the platform root from the compiled backend dist directory", () => {
    const backendRoot = process.cwd();
    const compiledBackendDistPath = path.join(backendRoot, "dist");

    expect(resolvePlatformRootFrom(compiledBackendDistPath)).toBe(
      path.resolve(backendRoot, ".."),
    );
  });

  test("builds the adapter when the bundled entrypoint is missing", async () => {
    const fileAccess = vi
      .fn()
      .mockRejectedValueOnce(new Error("missing"))
      .mockResolvedValueOnce(undefined);
    const packageFileRead = vi.fn().mockResolvedValue(`{
            "scripts": {
                "build": "tsc -p tsconfig.json"
            }
        }`);

    const buildProcess = new FakeChildProcess();
    const runtimeProcess = new FakeChildProcess();
    runtimeProcess.pid = 4242;

    const spawnProcess = vi
      .fn()
      .mockImplementationOnce(() => {
        queueMicrotask(() => {
          buildProcess.emit("exit", 0, null);
        });
        return buildProcess as unknown as ChildProcess;
      })
      .mockImplementationOnce(() => {
        queueMicrotask(() => {
          runtimeProcess.emit("spawn");
        });
        return runtimeProcess as unknown as ChildProcess;
      });

    const manager = new BundledGenericAdapterRuntimeManager({
      catalog: testCatalog,
      workspaceRootPath,
      fileAccess,
      packageFileRead,
      spawnProcess,
    });

    await manager.initialize();
    const summary = await manager.startAdapter("whatsapp");

    expect(fileAccess).toHaveBeenCalledTimes(2);
    expect(packageFileRead).toHaveBeenCalledWith(
      path.resolve(whatsappPackagePath, "package.json"),
      "utf8",
    );
    expect(spawnProcess).toHaveBeenNthCalledWith(
      1,
      process.platform === "win32"
        ? (process.env.ComSpec ?? "cmd.exe")
        : "/bin/sh",
      process.platform === "win32"
        ? ["/d", "/s", "/c", "tsc -p tsconfig.json"]
        : ["-lc", "tsc -p tsconfig.json"],
      expect.objectContaining({
        cwd: whatsappPackagePath,
        env: expect.objectContaining({
          [pathEnvKey]: expect.stringContaining(
            path.resolve(whatsappPackagePath, "node_modules", ".bin"),
          ),
        }),
      }),
    );
    expect(spawnProcess).toHaveBeenNthCalledWith(
      2,
      process.execPath,
      ["--enable-source-maps", whatsappEntrypointPath],
      expect.objectContaining({
        cwd: whatsappPackagePath,
      }),
    );
    expect(summary.status).toBe("running");
    expect(summary.pid).toBe(4242);
  });

  test("kills orphan process occupying the port before starting", async () => {
    const fileAccess = vi
      .fn()
      .mockRejectedValueOnce(new Error("missing"))
      .mockResolvedValueOnce(undefined);
    const packageFileRead = vi.fn().mockResolvedValue(`{
            "scripts": {
                "build": "tsc -p tsconfig.json"
            }
        }`);

    const killProcess = vi
      .fn<(pid: number, signal: number | NodeJS.Signals) => void>()
      .mockImplementation((pid, signal) => {
        if (pid === 99999 && signal === 0) throw new Error("ESRCH");
      });

    vi.spyOn(global, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ pid: 99999 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValue(new Response(null, { status: 200 }));

    const buildProcess = new FakeChildProcess();
    const runtimeProcess = new FakeChildProcess();
    runtimeProcess.pid = 4242;

    const spawnProcess = vi
      .fn()
      .mockImplementationOnce(() => {
        queueMicrotask(() => {
          buildProcess.emit("exit", 0, null);
        });
        return buildProcess as unknown as ChildProcess;
      })
      .mockImplementationOnce(() => {
        queueMicrotask(() => {
          runtimeProcess.emit("spawn");
        });
        return runtimeProcess as unknown as ChildProcess;
      });

    const manager = new BundledGenericAdapterRuntimeManager({
      catalog: testCatalogWithConnectionPage,
      workspaceRootPath,
      fileAccess,
      packageFileRead,
      spawnProcess,
      killProcess,
    });

    await manager.initialize();
    const summary = await manager.startAdapter("whatsapp");

    expect(killProcess).toHaveBeenCalledWith(99999, "SIGTERM");
    expect(summary.status).toBe("running");
    expect(summary.pid).toBe(4242);
  });

  test("skips orphan kill when port is free (ECONNREFUSED)", async () => {
    const fileAccess = vi
      .fn()
      .mockRejectedValueOnce(new Error("missing"))
      .mockResolvedValueOnce(undefined);
    const packageFileRead = vi.fn().mockResolvedValue(`{
            "scripts": {
                "build": "tsc -p tsconfig.json"
            }
        }`);

    const killProcess = vi.fn();

    vi.spyOn(global, "fetch")
      .mockRejectedValueOnce(new Error("ECONNREFUSED"))
      .mockResolvedValue(new Response(null, { status: 200 }));

    const buildProcess = new FakeChildProcess();
    const runtimeProcess = new FakeChildProcess();
    runtimeProcess.pid = 4242;

    const spawnProcess = vi
      .fn()
      .mockImplementationOnce(() => {
        queueMicrotask(() => {
          buildProcess.emit("exit", 0, null);
        });
        return buildProcess as unknown as ChildProcess;
      })
      .mockImplementationOnce(() => {
        queueMicrotask(() => {
          runtimeProcess.emit("spawn");
        });
        return runtimeProcess as unknown as ChildProcess;
      });

    const manager = new BundledGenericAdapterRuntimeManager({
      catalog: testCatalogWithConnectionPage,
      workspaceRootPath,
      fileAccess,
      packageFileRead,
      spawnProcess,
      killProcess,
    });

    await manager.initialize();
    const summary = await manager.startAdapter("whatsapp");

    expect(killProcess).not.toHaveBeenCalled();
    expect(summary.status).toBe("running");
    expect(summary.pid).toBe(4242);
  });

  test("force-kills orphan with SIGKILL after timeout", async () => {
    vi.useFakeTimers();

    try {
      const fileAccess = vi
        .fn()
        .mockRejectedValueOnce(new Error("missing"))
        .mockResolvedValueOnce(undefined);
      const packageFileRead = vi.fn().mockResolvedValue(`{
            "scripts": {
                "build": "tsc -p tsconfig.json"
            }
        }`);

      const killProcess = vi.fn();

      vi.spyOn(global, "fetch")
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ pid: 99999 }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        )
        .mockResolvedValue(new Response(null, { status: 200 }));

      const buildProcess = new FakeChildProcess();
      const runtimeProcess = new FakeChildProcess();
      runtimeProcess.pid = 4242;

      const spawnProcess = vi
        .fn()
        .mockImplementationOnce(() => {
          queueMicrotask(() => {
            buildProcess.emit("exit", 0, null);
          });
          return buildProcess as unknown as ChildProcess;
        })
        .mockImplementationOnce(() => {
          queueMicrotask(() => {
            runtimeProcess.emit("spawn");
          });
          return runtimeProcess as unknown as ChildProcess;
        });

      const manager = new BundledGenericAdapterRuntimeManager({
        catalog: testCatalogWithConnectionPage,
        workspaceRootPath,
        fileAccess,
        packageFileRead,
        spawnProcess,
        killProcess,
      });

      await manager.initialize();
      const startPromise = manager.startAdapter("whatsapp");

      await vi.advanceTimersByTimeAsync(1200);

      const summary = await startPromise;

      expect(killProcess).toHaveBeenCalledWith(99999, "SIGTERM");
      expect(killProcess).toHaveBeenCalledWith(99999, "SIGKILL");
      expect(summary.status).toBe("running");
    } finally {
      vi.useRealTimers();
    }
  });

  describe("prebuilt mode", () => {
    test("starts adapter without build when prebuilt entrypoint exists", async () => {
      const fileAccess = vi.fn().mockResolvedValueOnce(undefined);
      const packageFileRead = vi.fn();

      const runtimeProcess = new FakeChildProcess();
      runtimeProcess.pid = 5555;

      const spawnProcess = vi.fn().mockImplementationOnce(() => {
        queueMicrotask(() => {
          runtimeProcess.emit("spawn");
        });
        return runtimeProcess as unknown as ChildProcess;
      });

      const manager = new BundledGenericAdapterRuntimeManager({
        catalog: testCatalog,
        workspaceRootPath: prebuiltAdaptersRootPath,
        prebuiltMode: true,
        fileAccess,
        packageFileRead,
        spawnProcess,
      });

      await manager.initialize();
      const summary = await manager.startAdapter("whatsapp");

      expect(fileAccess).toHaveBeenCalledTimes(1);
      expect(fileAccess).toHaveBeenCalledWith(prebuiltWhatsappEntrypointPath);
      expect(packageFileRead).not.toHaveBeenCalled();
      expect(spawnProcess).toHaveBeenCalledTimes(1);
      expect(spawnProcess).toHaveBeenCalledWith(
        process.execPath,
        ["--enable-source-maps", prebuiltWhatsappEntrypointPath],
        expect.objectContaining({
          cwd: prebuiltWhatsappPackagePath,
        }),
      );
      expect(summary.status).toBe("running");
      expect(summary.pid).toBe(5555);
    });

    test("throws clear error when prebuilt entrypoint is missing", async () => {
      const fileAccess = vi.fn().mockRejectedValueOnce(new Error("ENOENT"));
      const packageFileRead = vi.fn();
      const spawnProcess = vi.fn();

      const manager = new BundledGenericAdapterRuntimeManager({
        catalog: testCatalog,
        workspaceRootPath: prebuiltAdaptersRootPath,
        prebuiltMode: true,
        fileAccess,
        packageFileRead,
        spawnProcess,
      });

      await manager.initialize();

      try {
        await manager.startAdapter("whatsapp");
        expect.unreachable("should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(ApiError);
        expect((error as ApiError).statusCode).toBe(409);
        expect((error as ApiError).message).toContain(
          prebuiltWhatsappEntrypointPath,
        );
        expect((error as ApiError).message).toContain(
          "built during image creation",
        );
      }

      expect(packageFileRead).not.toHaveBeenCalled();
      expect(spawnProcess).not.toHaveBeenCalled();
    });
  });
});
