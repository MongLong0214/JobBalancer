import { execFileSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";

export const kinds = ["swift-build", "swift-test", "numeric", "serial", "encode"];
const size = {
  files: 80, functions: 150, testIterations: 8_000_000,
  dimension: 3072, products: 120, serialIterations: 500_000_000,
  video: "1920x1080", frames: 3600,
};

// Keep only the backend name. NumPy's full configuration can include local paths.
const probe = `
import numpy as np
import contextlib, io
blas = getattr(np.__config__, "CONFIG", {}).get("Build Dependencies", {}).get("blas", {})
if blas.get("name"):
    print(blas["name"])
else:
    config = io.StringIO()
    with contextlib.redirect_stdout(config):
        np.show_config()
    info = config.getvalue().lower()
    names = ("openblas", "accelerate", "veclib", "mkl", "blis", "flexiblas", "blas")
    print(next((name for name in names if name in info), "unknown"))
`;

export function preflight(jobs, cwd, exec = execFileSync) {
  for (const job of jobs) {
    if (!job.argv) continue;
    const tool = job.argv[0];
    const paths = tool.includes("/") ? [tool] :
      (process.env.PATH ?? "").split(delimiter).map(dir => join(dir, tool));
    if (!paths.some(path => {
      if (!isAbsolute(path)) return false;
      try {
        accessSync(path, constants.X_OK);
        return statSync(path).isFile();
      } catch {
        return false;
      }
    })) throw new Error("Cannot find executable " + tool);
  }
  const required = new Set(jobs.filter(job => !job.argv).map(job => job.kind));
  function check(tool, args, name = tool) {
    try {
      return exec(tool, args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
    } catch (error) {
      throw new Error(`Cannot run ${name}: ${error.message}`);
    }
  }
  if (required.has("swift-build") || required.has("swift-test")) check("swiftc", ["--version"]);
  if (required.has("swift-build")) check("swift", ["build", "--help"]);
  if (required.has("swift-test")) check("swift", ["test", "--help"]);
  if (required.has("encode")) {
    if (!/\blibx264\b/.test(check("ffmpeg", ["-hide_banner", "-encoders"])))
      throw new Error("ffmpeg requires the libx264 encoder");
    if (!/\btestsrc2\b/.test(check("ffmpeg", ["-hide_banner", "-filters"])))
      throw new Error("ffmpeg requires the testsrc2 filter");
  }
  if (required.has("serial") || required.has("numeric")) check("python3", ["--version"]);
  if (required.has("numeric")) return check("python3", ["-B", "-c", probe], "python3 with NumPy");
}

export async function generate(kind, cwd) {
  const write = (file, source) => writeFile(join(cwd, file), source);
  if (kind === "numeric") return write("numeric.py", `
import numpy as np
rng = np.random.default_rng(42)
a = rng.random((${size.dimension}, ${size.dimension}))
b = rng.random(a.shape)
out = np.empty_like(a)
for _ in range(${size.products}):
    np.matmul(a, b, out=out)
`);
  if (kind === "serial") return write("serial.py", `
value = 1
for _ in range(${size.serialIterations}):
    value = (1664525 * value + 1013904223) & 0xffffffff
print(value)
`);
  if (kind === "encode") return; // FFmpeg synthesizes the input in memory.
  await mkdir(join(cwd, "Sources", "Kernel"), { recursive: true });
  await mkdir(join(cwd, "Tests", "KernelTests"), { recursive: true });
  await write("Package.swift", `// swift-tools-version: 5.9
import PackageDescription
let package = Package(name: "Kernel", targets: [
    .target(name: "Kernel"),
    .testTarget(name: "KernelTests", dependencies: ["Kernel"])
])
`);
  let tests = "import XCTest\nimport Kernel\nfinal class KernelTests: XCTestCase {\n";
  for (let i = 0; i < size.files; i++) {
    const functions = Array.from({ length: size.functions }, (_, j) =>
      `    public static func step${j}(_ x: UInt32) -> UInt32 {
        let y = x &* 1664525 &+ ${1013904223 + i + j}
        return y ^ (y >> 16)
    }`).join("\n");
    await write(`Sources/Kernel/Block${i}.swift`, `public enum Block${i} {\n${functions}\n}\n`);
    tests += `    func testBlock${i}() {
        var x: UInt32 = 1
        for _ in 0..<${size.testIterations} { x = Block${i}.step0(x) }
        let y = x &* 1664525 &+ ${1013904223 + i}
        XCTAssertEqual(Block${i}.step0(x), y ^ (y >> 16))
    }
`;
  }
  await write("Tests/KernelTests/KernelTests.swift", tests + "}\n");
}

export function workload(kind, cores, cwd, env) {
  const n = String(cores);
  switch (kind) {
    case "swift-build":
    case "swift-test": {
      const testing = kind === "swift-test";
      env.CLANG_MODULE_CACHE_PATH = join(cwd, "clang-cache");
      env.SWIFT_MODULE_CACHE_PATH = join(cwd, "swift-cache");
      env.SWIFTPM_MODULECACHE_OVERRIDE = env.SWIFT_MODULE_CACHE_PATH;
      return ["swift", testing ? "test" : "build", "-j", n,
        "--scratch-path", join(cwd, "scratch"), "--cache-path", join(cwd, "cache"),
        "--manifest-cache", "local", "-Xswiftc", "-module-cache-path",
        "-Xswiftc", env.SWIFTPM_MODULECACHE_OVERRIDE,
        ...(testing ? ["--parallel", "--num-workers", n] : [])];
    }
    case "numeric":
      env.OMP_NUM_THREADS = env.OPENBLAS_NUM_THREADS = n;
      return ["python3", "-B", "numeric.py"];
    case "serial":
      return ["python3", "-B", "serial.py"];
    case "encode":
      return ["ffmpeg", "-v", "error", "-nostdin", "-f", "lavfi", "-i",
        `testsrc2=size=${size.video}:rate=30`, "-frames:v", String(size.frames),
        "-c:v", "libx264", "-threads", n, "-f", "null", "-"];
    default:
      throw new Error("Unknown workload " + kind);
  }
}
