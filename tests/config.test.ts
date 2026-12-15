import type { AxiosRequestConfig } from "axios";
import type * as nodeFs from "fs";
import * as os from "os";
import * as path from "path";
import { GenericClientConfig, InClusterConfig } from "../src";

const realFs: typeof nodeFs = jest.requireActual("fs");

const serviceAccountTokenPath = "/var/run/secrets/kubernetes.io/serviceaccount/token";
const oneMinuteAndASecond = 61_000;

const configWithTokenFile = (tokenFile: string): GenericClientConfig =>
    new GenericClientConfig({
        apiVersion: "v1",
        users: [{ name: "foo", user: { tokenFile } }],
        clusters: [{ name: "foo", cluster: { server: "https://kubernetes" } }],
        contexts: [{ name: "foo", context: { user: "foo", cluster: "foo" } }],
        "current-context": "foo",
    });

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

    test("sends the token read from tokenFile", () => {
        const config = configWithTokenFile(tokenFile);

        expect(config.mapHeaders({})).toHaveProperty("authorization", "Bearer first-token");
        expect(config.mapAxiosOptions<AxiosRequestConfig>({}).headers).toHaveProperty(
            "authorization",
            "Bearer first-token",
        );
    });

    test("sends a rotated token from tokenFile in watch headers", () => {
        const config = configWithTokenFile(tokenFile);
        config.mapHeaders({});

        realFs.writeFileSync(tokenFile, "rotated-token");
        jest.advanceTimersByTime(oneMinuteAndASecond);

        expect(config.mapHeaders({})).toHaveProperty("authorization", "Bearer rotated-token");
    });

    test("sends a rotated token from tokenFile in REST requests", () => {
        const config = configWithTokenFile(tokenFile);
        config.mapAxiosOptions({});

        realFs.writeFileSync(tokenFile, "rotated-token");
        jest.advanceTimersByTime(oneMinuteAndASecond);

        expect(config.mapAxiosOptions<AxiosRequestConfig>({}).headers).toHaveProperty(
            "authorization",
            "Bearer rotated-token",
        );
    });

    test("keeps sending the last token when tokenFile becomes unreadable", () => {
        const config = configWithTokenFile(tokenFile);

        realFs.rmSync(tokenFile);
        jest.advanceTimersByTime(oneMinuteAndASecond);

        expect(config.mapHeaders({})).toHaveProperty("authorization", "Bearer first-token");
    });

    test("fails on construction when tokenFile cannot be read", () => {
        realFs.rmSync(tokenFile);

        expect(() => configWithTokenFile(tokenFile)).toThrow();
    });
});

describe(InClusterConfig.name, () => {
    let currentServiceAccountToken: string;

    beforeEach(() => {
        jest.useFakeTimers();
        currentServiceAccountToken = "first-token";
        const readFileSync = realFs.readFileSync;
        jest.spyOn(realFs, "readFileSync").mockImplementation(((file: nodeFs.PathOrFileDescriptor, options?: unknown) =>
            file === serviceAccountTokenPath
                ? currentServiceAccountToken
                : readFileSync(file, options as never)) as typeof realFs.readFileSync);
    });

    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    test("sends the rotated service account token after the kubelet replaced it", () => {
        const config = new InClusterConfig();
        expect(config.mapHeaders({})).toHaveProperty("authorization", "Bearer first-token");

        currentServiceAccountToken = "rotated-token";
        jest.advanceTimersByTime(oneMinuteAndASecond);

        expect(config.mapHeaders({})).toHaveProperty("authorization", "Bearer rotated-token");
    });
});
