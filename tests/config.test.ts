import type { AxiosRequestConfig } from "axios";
import type * as nodeFs from "fs";
import * as os from "os";
import * as path from "path";
import { GenericClientConfig, InClusterConfig } from "../src";
import { User } from "../src/types/config";

const realFs: typeof nodeFs = jest.requireActual("fs");

const serviceAccountTokenPath = "/var/run/secrets/kubernetes.io/serviceaccount/token";
const justBeforeOneMinute = 59_000;
const oneMinuteAndASecond = 61_000;

const configForUser = (user: User["user"]): GenericClientConfig =>
    new GenericClientConfig({
        apiVersion: "v1",
        users: [{ name: "foo", user }],
        clusters: [{ name: "foo", cluster: { server: "https://kubernetes" } }],
        contexts: [{ name: "foo", context: { user: "foo", cluster: "foo" } }],
        "current-context": "foo",
    });

const restAuthorizationHeaders = (config: GenericClientConfig): string[] => {
    const headers = config.mapAxiosOptions<AxiosRequestConfig>({}).headers ?? {};

    return Object.keys(headers)
        .filter((name) => name.toLowerCase() === "authorization")
        .map((name) => String(headers[name]));
};

const watchAuthorizationHeader = (config: GenericClientConfig): string | undefined =>
    config.mapHeaders({}).authorization;

describe(GenericClientConfig.name, () => {
    let tokenFile: string;

    beforeEach(() => {
        jest.useFakeTimers();
        tokenFile = path.join(realFs.mkdtempSync(path.join(os.tmpdir(), "node-kubernetes-")), "token");
        realFs.writeFileSync(tokenFile, "first-token\n");
    });

    afterEach(() => {
        jest.useRealTimers();
        realFs.rmSync(path.dirname(tokenFile), { recursive: true, force: true });
    });

    describe("with a static token", () => {
        test("sends exactly one authorization header in REST requests", () => {
            const config = configForUser({ token: "static-token" });

            expect(restAuthorizationHeaders(config)).toEqual(["Bearer static-token"]);
        });

        test("sends the token in watch headers", () => {
            const config = configForUser({ token: "static-token" });

            expect(watchAuthorizationHeader(config)).toBe("Bearer static-token");
        });
    });

    describe("with a tokenFile", () => {
        test("sends exactly one authorization header in REST requests", () => {
            const config = configForUser({ tokenFile });

            expect(restAuthorizationHeaders(config)).toEqual(["Bearer first-token"]);
        });

        test("keeps sending the cached token within one minute", () => {
            const config = configForUser({ tokenFile });

            realFs.writeFileSync(tokenFile, "rotated-token");
            jest.advanceTimersByTime(justBeforeOneMinute);

            expect(watchAuthorizationHeader(config)).toBe("Bearer first-token");
        });

        test("sends a rotated token in watch headers", () => {
            const config = configForUser({ tokenFile });

            realFs.writeFileSync(tokenFile, "rotated-token");
            jest.advanceTimersByTime(oneMinuteAndASecond);

            expect(watchAuthorizationHeader(config)).toBe("Bearer rotated-token");
        });

        test("sends a rotated token in REST requests", () => {
            const config = configForUser({ tokenFile });

            realFs.writeFileSync(tokenFile, "rotated-token");
            jest.advanceTimersByTime(oneMinuteAndASecond);

            expect(restAuthorizationHeaders(config)).toEqual(["Bearer rotated-token"]);
        });

        test("caches the rotated token for another minute", () => {
            const config = configForUser({ tokenFile });
            realFs.writeFileSync(tokenFile, "rotated-token");
            jest.advanceTimersByTime(oneMinuteAndASecond);
            watchAuthorizationHeader(config);

            realFs.writeFileSync(tokenFile, "third-token");
            jest.advanceTimersByTime(justBeforeOneMinute);

            expect(watchAuthorizationHeader(config)).toBe("Bearer rotated-token");
        });

        test("keeps the last token while the file is unreadable and picks up the next one", () => {
            const config = configForUser({ tokenFile });

            realFs.rmSync(tokenFile);
            jest.advanceTimersByTime(oneMinuteAndASecond);
            expect(watchAuthorizationHeader(config)).toBe("Bearer first-token");

            realFs.writeFileSync(tokenFile, "rotated-token");
            jest.advanceTimersByTime(oneMinuteAndASecond);
            expect(watchAuthorizationHeader(config)).toBe("Bearer rotated-token");
        });

        test("keeps the last token when the file becomes empty", () => {
            const config = configForUser({ tokenFile });

            realFs.writeFileSync(tokenFile, "\n");
            jest.advanceTimersByTime(oneMinuteAndASecond);

            expect(watchAuthorizationHeader(config)).toBe("Bearer first-token");
        });

        test("waits a full minute after a failed read before reading again", () => {
            const config = configForUser({ tokenFile });
            realFs.rmSync(tokenFile);
            jest.advanceTimersByTime(oneMinuteAndASecond);
            watchAuthorizationHeader(config);

            realFs.writeFileSync(tokenFile, "rotated-token");
            jest.advanceTimersByTime(justBeforeOneMinute);
            expect(watchAuthorizationHeader(config)).toBe("Bearer first-token");

            jest.advanceTimersByTime(oneMinuteAndASecond - justBeforeOneMinute);
            expect(watchAuthorizationHeader(config)).toBe("Bearer rotated-token");
        });

        test("fails on construction when the file does not exist", () => {
            realFs.rmSync(tokenFile);

            expect(() => configForUser({ tokenFile })).toThrow(/ENOENT/);
        });

        test("fails on construction when the file is empty", () => {
            realFs.writeFileSync(tokenFile, "");

            expect(() => configForUser({ tokenFile })).toThrow(/empty/);
        });
    });

    describe("with a static token and a tokenFile", () => {
        test("prefers the token read from the file", () => {
            const config = configForUser({ token: "static-token", tokenFile });

            expect(watchAuthorizationHeader(config)).toBe("Bearer first-token");
            expect(restAuthorizationHeaders(config)).toEqual(["Bearer first-token"]);
        });

        test("falls back to the static token while the file has never been readable", () => {
            realFs.rmSync(tokenFile);

            const config = configForUser({ token: "static-token", tokenFile });

            expect(watchAuthorizationHeader(config)).toBe("Bearer static-token");
        });

        test("falls back to the static token while the file is empty", () => {
            realFs.writeFileSync(tokenFile, " \n");

            const config = configForUser({ token: "static-token", tokenFile });

            expect(watchAuthorizationHeader(config)).toBe("Bearer static-token");
        });

        test("keeps the file token read on construction when the file disappears before the first request", () => {
            const config = configForUser({ token: "static-token", tokenFile });

            realFs.rmSync(tokenFile);

            expect(watchAuthorizationHeader(config)).toBe("Bearer first-token");
        });

        test("switches to the file once it becomes readable", () => {
            realFs.rmSync(tokenFile);
            const config = configForUser({ token: "static-token", tokenFile });

            realFs.writeFileSync(tokenFile, "rotated-token");
            jest.advanceTimersByTime(oneMinuteAndASecond);

            expect(watchAuthorizationHeader(config)).toBe("Bearer rotated-token");
        });
    });

    describe("with username and password", () => {
        const basicCredentials = "Basic " + Buffer.from("alice:secret").toString("base64");

        test("sends basic credentials in watch headers", () => {
            const config = configForUser({ username: "alice", password: "secret" });

            expect(watchAuthorizationHeader(config)).toBe(basicCredentials);
        });

        test("sends basic credentials in REST requests", () => {
            const config = configForUser({ username: "alice", password: "secret" });

            expect(config.mapAxiosOptions<AxiosRequestConfig>({}).auth).toEqual({
                username: "alice",
                password: "secret",
            });
            expect(restAuthorizationHeaders(config)).toEqual([basicCredentials]);
        });

        test("takes precedence over a token on both transports", () => {
            const config = configForUser({ token: "static-token", username: "alice", password: "secret" });

            expect(watchAuthorizationHeader(config)).toBe(basicCredentials);
            expect(restAuthorizationHeaders(config)).toEqual([basicCredentials]);
        });
    });

    test("uses the cluster and user of the current context", () => {
        const config = new GenericClientConfig({
            apiVersion: "v1",
            users: [
                { name: "first-user", user: { token: "first-user-token" } },
                { name: "second-user", user: { token: "second-user-token" } },
            ],
            clusters: [
                { name: "first-cluster", cluster: { server: "https://first" } },
                { name: "second-cluster", cluster: { server: "https://second/" } },
            ],
            contexts: [
                { name: "first-context", context: { user: "first-user", cluster: "first-cluster" } },
                {
                    name: "second-context",
                    context: { user: "second-user", cluster: "second-cluster", namespace: "apps" },
                },
            ],
            "current-context": "second-context",
        });

        expect(config.apiServerURL).toBe("https://second");
        expect(config.namespace).toBe("apps");
        expect(watchAuthorizationHeader(config)).toBe("Bearer second-user-token");
        expect(restAuthorizationHeaders(config)).toEqual(["Bearer second-user-token"]);
    });
});

describe(InClusterConfig.name, () => {
    let currentServiceAccountToken: string;

    beforeEach(() => {
        jest.useFakeTimers();
        currentServiceAccountToken = "first-token";
        const originalReadFileSync = realFs.readFileSync;
        jest.spyOn(realFs, "readFileSync").mockImplementation(((file: nodeFs.PathOrFileDescriptor, options?: unknown) =>
            file === serviceAccountTokenPath
                ? currentServiceAccountToken
                : originalReadFileSync(file, options as never)) as typeof realFs.readFileSync);
    });

    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    test("sends the rotated service account token after the kubelet replaced it", () => {
        const config = new InClusterConfig();
        expect(watchAuthorizationHeader(config)).toBe("Bearer first-token");

        currentServiceAccountToken = "rotated-token";
        jest.advanceTimersByTime(oneMinuteAndASecond);

        expect(watchAuthorizationHeader(config)).toBe("Bearer rotated-token");
    });
});
