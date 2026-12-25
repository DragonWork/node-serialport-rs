# Changelog

## What's Changed in v1.4.0 (2026-12-25)

* chore(deps): bump DragonWork/install-action from 1.2.2 to 1.2.4 in the actions group across 1 directory (#47) by @dependabot[bot] in [#47](https://github.com/DragonWork/node-serialport-rs/pull/47)
* chore(deps): bump prettier from 3.10.2 to 3.10.3 in the compatible-npm-updates group (#46) by @dependabot[bot] in [#46](https://github.com/DragonWork/node-serialport-rs/pull/46)
* chore(deps): bump typescript from 7.0.2 to 7.1.2 in the compatible-npm-updates group (#48) by @dependabot[bot] in [#48](https://github.com/DragonWork/node-serialport-rs/pull/48)
* build(deps): bump the compatible-cargo-updates group across 1 directory with 4 updates (#50) by @dependabot[bot] in [#50](https://github.com/DragonWork/node-serialport-rs/pull/50)
* build(deps): refresh Rust dependencies and Node development tools by @DragonWork
* fix(stream): preserve pending I/O and backpressure across open and close by @DragonWork
* fix(binding): handle close between native and stream open by @DragonWork
* fix(binding): validate write vectors before sending any bytes by @DragonWork
* fix(mock): reserve writes before reading caller buffers by @DragonWork
* perf(io): skip write buffer moves and redundant short-read bursts by @DragonWork
* fix(parsers): accept Uint8Array views in space packets by @DragonWork
* perf(parsers): cache CCTalk lengths and filter packet markers by @DragonWork
* perf(io): coalesce ready reads during pending writes by @DragonWork

**Full Changelog**: https://github.com/DragonWork/node-serialport-rs/compare/v1.3.0...v1.4.0

## What's Changed in v1.3.0 (2026-12-12)

* refactor(windows): simplify FTDI channel suffix handling by @DragonWork
* fix(unix): keep drains pending after an interrupted queue probe by @DragonWork
* test: wait for serial progress and use virtual time for timeouts by @DragonWork
* fix(release): retry interrupted downloads and honor Retry-After by @DragonWork
* ci: retry failed runs when macOS jobs never get a runner by @DragonWork
* build: refresh public declarations before checking types by @DragonWork
* fix(binding): honor buffer length consistently across write paths by @DragonWork
* perf(parsers): skip queue work for contiguous frames and single-byte delimiters by @DragonWork
* test(bench): detect failed echo helpers and missing parser output by @DragonWork
* fix(reactor): isolate device opens from stalled drains and cancel queued opens by @DragonWork
* fix(parsers): snapshot shared SLIP payloads before counting escapes by @DragonWork
* fix(binding): guard reentrant writes and read vector entries once by @DragonWork
* perf(stream): reuse short read buffers and copy mock fragments directly by @DragonWork
* chore(deps): update Node types and allow compatible npm dev upgrades by @DragonWork
* build(deps): raise minimum Rust dependency versions by @DragonWork
* docs: sync third-party notices with Cargo.lock by @DragonWork
* docs: add package and CI badges to the README by @DragonWork

**Full Changelog**: https://github.com/DragonWork/node-serialport-rs/compare/v1.2.1...v1.3.0

## What's Changed in v1.2.1 (2026-12-10)

* fix(release): wait for public npm tarballs by @DragonWork
* build(deps): bump windows-sys from 0.61.2 to 0.101.0 (#40) by @dependabot[bot] in [#40](https://github.com/DragonWork/node-serialport-rs/pull/40)
* chore(deps): bump the compatible-npm-updates group across 1 directory with 2 updates (#41) by @dependabot[bot] in [#41](https://github.com/DragonWork/node-serialport-rs/pull/41)
* chore(deps): bump the actions group across 1 directory with 2 updates (#44) by @dependabot[bot] in [#44](https://github.com/DragonWork/node-serialport-rs/pull/44)
* build(deps): bump the compatible-cargo-updates group with 2 updates (#43) by @dependabot[bot] in [#43](https://github.com/DragonWork/node-serialport-rs/pull/43)

**Full Changelog**: https://github.com/DragonWork/node-serialport-rs/compare/v1.2.0...v1.2.1

## What's Changed in v1.2.0 (2026-11-25)

* chore(deps): update Rust dependencies by @DragonWork
* feat(packaging): publish platform-specific native addons by @DragonWork
* fix(release): reuse prepared release notes on retries by @DragonWork

**Full Changelog**: https://github.com/DragonWork/node-serialport-rs/compare/v1.1.0...v1.2.0

## What's Changed in v1.1.0 (2026-11-23)

* test: remove one-off adapter check by @DragonWork
* fix(binding): queue idle drains before later writes by @DragonWork
* fix(parsers): preserve regex frame encoding by @DragonWork
* fix(windows): honor RTS flow control modes by @DragonWork
* fix(unix): preserve modem control errno (closes #35) by @DragonWork
* fix(serial): keep reads live during output drain by @DragonWork
* feat(unix): support terminal read thresholds by @DragonWork
* feat(serial): configure DTR on a single device open by @DragonWork
* ci(release): test packed addons on Alpine and Windows ARM64 by @DragonWork
* fix(stream): order drains around buffered writes by @DragonWork
* perf(serial): size reads to available receive capacity by @DragonWork
* perf(binding): pack fragmented writes in one pass by @DragonWork
* perf(parsers): scan packet delimiters by buffer span by @DragonWork
* fix(serial): respect driver-managed RTS by @DragonWork
* feat(linux): support driver low-latency mode by @DragonWork
* perf(windows): read modem status in one call by @DragonWork
* fix(unix): allow EOPNOTSUPP for break control (closes #36) by @Azq2

**Full Changelog**: https://github.com/DragonWork/node-serialport-rs/compare/v1.0.0...v1.1.0

## What's Changed in v1.0.0 (2026-11-18)

* chore(deps): bump prettier from 3.9.10 to 3.10.1 in the compatible-npm-updates group (#33) by @dependabot[bot] in [#33](https://github.com/DragonWork/node-serialport-rs/pull/33)
* build(deps): bump mio from 1.2.4 to 1.2.5 in the compatible-cargo-updates group (#32) by @dependabot[bot] in [#32](https://github.com/DragonWork/node-serialport-rs/pull/32)
* build(rust): follow stable for development and releases by @DragonWork
* refactor(rust): modernize resource handling for Rust 1.100 by @DragonWork
* fix(windows): throttle empty reads across wakeups by @DragonWork
* fix(serial): preserve terminal inline write errors by @DragonWork
* perf(binding): pack small fragmented writes by @DragonWork
* test(serial): read the PTY during resized writes by @DragonWork
* build(node)!: support Node.js 22 through 26 by @DragonWork
* build(deps): bump nix from 0.31.3 to 0.32.0 (#34) by @dependabot[bot] in [#34](https://github.com/DragonWork/node-serialport-rs/pull/34)
* build(node): derive support from maintained LTS releases by @DragonWork
* docs: remove internal guides by @DragonWork
* docs: clarify Node.js LTS support by @DragonWork

**Full Changelog**: https://github.com/DragonWork/node-serialport-rs/compare/v0.7.3...v1.0.0

## What's Changed in v0.7.3 (2026-11-12)

* fix(windows): retry empty serial reads (closes #31) by @DragonWork
* test(windows): cover idle reads and device recovery by @DragonWork
* build(deps): upgrade Cargo dependencies by @DragonWork

**Full Changelog**: https://github.com/DragonWork/node-serialport-rs/compare/v0.7.2...v0.7.3

## What's Changed in v0.7.2 (2026-11-12)

* chore(deps): bump DragonWork/install-action from 1.2.1 to 1.2.2 in the actions group (#28) by @dependabot[bot] in [#28](https://github.com/DragonWork/node-serialport-rs/pull/28)
* build(deps): bump the compatible-cargo-updates group across 1 directory with 2 updates (#29) by @dependabot[bot] in [#29](https://github.com/DragonWork/node-serialport-rs/pull/29)
* fix(windows): remove read timer delay (closes #30) by @DragonWork

**Full Changelog**: https://github.com/DragonWork/node-serialport-rs/compare/v0.7.1...v0.7.2

## What's Changed in v0.7.1 (2026-11-02)

* chore(deps): bump the actions group across 1 directory with 2 updates by @dependabot[bot]
* chore(deps): bump the actions group across 1 directory with 2 updates (#24) by @DragonWork in [#24](https://github.com/DragonWork/node-serialport-rs/pull/24)
* chore(deps): require Rust 1.99.1 and refresh Rust crates by @DragonWork
* build: set verified Rust MSRV by @DragonWork
* ci: fix installer pins by @DragonWork
* chore(deps): bump @types/node by @dependabot[bot]
* chore(deps): bump @types/node from 26.6.5 to 26.6.6 in the compatible-npm-updates group (#25) by @DragonWork in [#25](https://github.com/DragonWork/node-serialport-rs/pull/25)
* build(deps): bump the compatible-cargo-updates group with 2 updates by @dependabot[bot]
* build(deps): bump the compatible-cargo-updates group with 2 updates (#26) by @DragonWork in [#26](https://github.com/DragonWork/node-serialport-rs/pull/26)

**Full Changelog**: https://github.com/DragonWork/node-serialport-rs/compare/v0.7.0...v0.7.1

## What's Changed in v0.7.0 (2026-10-16)

* fix(api): validate a single snapshot of binding options by @DragonWork
* feat(stream): support cancellation and resilient binding errors by @DragonWork
* feat(parsers): bound decoded SLIP frame lengths by @DragonWork
* feat(api): expose frozen runtime version metadata by @DragonWork
* perf(binding): skip pending records for inline writes by @DragonWork
* perf(parsers): copy unescaped SLIP payloads in bulk by @DragonWork
* feat(api): add async controls and structured transport errors by @DragonWork
* test: migrate all suites and helpers to strict TypeScript by @DragonWork
* chore(deps): bump the actions group across 1 directory with 5 updates (#18) by @dependabot[bot] in [#18](https://github.com/DragonWork/node-serialport-rs/pull/18)
* chore(deps): bump the compatible-npm-updates group with 2 updates (#17) by @dependabot[bot] in [#17](https://github.com/DragonWork/node-serialport-rs/pull/17)
* chore(deps): bump the actions group across 1 directory with 2 updates (#21) by @dependabot[bot] in [#21](https://github.com/DragonWork/node-serialport-rs/pull/21)
* build(deps): bump tokio by @dependabot[bot]
* fix: replace deprecated AsyncFd constructor by @DragonWork
* build(deps): update Rust dependencies by @DragonWork
* fix: update Rust dependencies and AsyncFd registration (#19) by @DragonWork in [#19](https://github.com/DragonWork/node-serialport-rs/pull/19)
* fix: validate intrinsic read buffer lengths by @DragonWork
* fix: preserve regex parser input order by @DragonWork
* fix: prevent destroyed streams from resuming I/O by @DragonWork
* fix(types): constrain supported parity values by @DragonWork
* docs: clarify FTDI serial fallback by @DragonWork

**Full Changelog**: https://github.com/DragonWork/node-serialport-rs/compare/v0.6.0...v0.7.0

## What's Changed in v0.6.0 (2026-10-06)

* chore(deps): bump the actions group across 1 directory with 2 updates (#12) by @dependabot[bot] in [#12](https://github.com/DragonWork/node-serialport-rs/pull/12)
* build(deps): bump napi-derive from 3.6.9 to 3.6.10 in the compatible-cargo-updates group (#11) by @dependabot[bot] in [#11](https://github.com/DragonWork/node-serialport-rs/pull/11)
* build(deps): update dependencies by @DragonWork
* refactor(rust): modernize APIs and require Rust 1.98 by @DragonWork
* perf(rust): mark exceptional paths as cold by @DragonWork
* refactor(serial): replace tokio-serial with native async adapters by @DragonWork
* perf(read): reuse initialized buffers and inline small payloads by @DragonWork
* perf(workers): reduce worker and session bookkeeping by @DragonWork
* perf(windows): normalize USB identifiers once by @DragonWork
* build(deps): update napi dependencies by @DragonWork
* perf(rust): reserve cold hints for exceptional failures by @DragonWork
* build(deps): update Node.js types to 26.6.4 by @DragonWork
* ci(rust): track stable and test beta by @DragonWork
* fix(serial): harden setup validation and transport lifecycle coverage by @DragonWork
* fix(serial): keep read credits flowing under command backpressure by @DragonWork
* perf(serial): reduce burst locking and error-path overhead by @DragonWork
* fix(stream): preserve queued read order after listener exceptions by @DragonWork
* perf(serial): complete uncontended vectored writes inline by @DragonWork
* perf(rust): remove unhelpful validation and setup hints by @DragonWork
* test(serial): cover flush and live configuration by @DragonWork
* build(deps): update napi bindings by @DragonWork

**Full Changelog**: https://github.com/DragonWork/node-serialport-rs/compare/v0.5.0...v0.6.0

## What's Changed in v0.5.0 (2026-09-28)

* feat: expand Windows port metadata by @DragonWork
* feat: add macOS port locations by @DragonWork
* chore(deps): update dependencies by @DragonWork

**Full Changelog**: https://github.com/DragonWork/node-serialport-rs/compare/v0.4.0...v0.5.0

## What's Changed in v0.4.0 (2026-09-27)

* feat: expand SerialPort compatibility exports by @DragonWork
* ci: run tests on pushes and pull requests by @DragonWork
* chore(deps): bump prettier from 3.9.8 to 3.9.9 in the compatible-npm-updates group across 1 directory (#7) by @dependabot[bot] in [#7](https://github.com/DragonWork/node-serialport-rs/pull/7)
* perf: reuse small read buffers by @DragonWork
* chore(deps): bump taiki-e/install-action from 2.87.18 to 2.87.20 in the actions group across 1 directory (#8) by @dependabot[bot] in [#8](https://github.com/DragonWork/node-serialport-rs/pull/8)
* chore(deps): bump @types/node from 26.6.2 to 26.6.3 in the compatible-npm-updates group (#9) by @dependabot[bot] in [#9](https://github.com/DragonWork/node-serialport-rs/pull/9)

**Full Changelog**: https://github.com/DragonWork/node-serialport-rs/compare/v0.3.2...v0.4.0

## What's Changed in v0.3.2 (2026-09-22)

* build(deps): update dependencies and fix dependabot.yml by @DragonWork
* chore(deps): update npm dev dependencies by @DragonWork

**Full Changelog**: https://github.com/DragonWork/node-serialport-rs/compare/v0.3.1...v0.3.2

## What's Changed in v0.3.1 (2026-09-21)

* perf: reuse batch delivery callback by @DragonWork
* chore(deps): bump dtolnay/rust-toolchain from 6c977a6 to 02cb101 in the actions group (#5) by @dependabot[bot] in [#5](https://github.com/DragonWork/node-serialport-rs/pull/5)
* chore(deps): bump the cargo group with 3 updates (#4) by @dependabot[bot] in [#4](https://github.com/DragonWork/node-serialport-rs/pull/4)

**Full Changelog**: https://github.com/DragonWork/node-serialport-rs/compare/v0.3.0...v0.3.1

## What's Changed in v0.3.0 (2026-09-18)

* fix(stream): preserve close context and recover failed cancellation by @DragonWork
* feat(parsers): bound delimiter frames and reduce SLIP copies by @DragonWork
* fix(build): clean superseded debug caches after release by @DragonWork
* perf(native): reduce vectored write buffer overhead by @DragonWork
* style: standardize JavaScript and TypeScript with Prettier by @DragonWork
* perf(native): batch ready serial reads automatically by @DragonWork
* perf(binding): reuse whole buffers in vectored writes by @DragonWork
* perf(native): borrow fixed completion event labels by @DragonWork
* test: avoid macOS PTY deadlock in batching tests by @DragonWork
* perf(native): deliver first read before batching followers by @DragonWork
* style: prefer concise arrows and multiline JSON by @DragonWork
* chore(deps): bump the cargo group with 2 updates (#3) by @dependabot[bot] in [#3](https://github.com/DragonWork/node-serialport-rs/pull/3)

**Full Changelog**: https://github.com/DragonWork/node-serialport-rs/compare/v0.2.0...v0.3.0

## What's Changed in v0.2.0 (2026-09-16)

* fix(stream): preserve SerialPort 13 control and drain behavior by @DragonWork
* perf(parsers): avoid buffer views when discarding partial chunks by @DragonWork
* fix(stream): honor EOF from custom bindings by @DragonWork
* fix(io): retry interrupted transfers without starving peers by @DragonWork
* test(ci): check compatibility against SerialPort 13 by @DragonWork
* test(io): guard idle callback and promise progress by @DragonWork
* perf(build): use fat LTO for release builds by @DragonWork
* feat(platforms): expand native release targets by @DragonWork
* refactor(runtime): compile from strict TypeScript by @DragonWork
* fix(build): clean successful release caches safely by @DragonWork
* fix(build): normalize checkout paths before cache cleanup by @DragonWork
* feat(release): publish verified archives after all checks by @DragonWork
* docs(bench): compare 0.2.0 with patched C++ on x64 by @DragonWork
* docs(bench): consolidate 0.2.0 comparisons by @DragonWork
* feat(release): automate manual versioned releases by @DragonWork

**Full Changelog**: https://github.com/DragonWork/node-serialport-rs/compare/v0.1.1...v0.2.0

## What's Changed in v0.1.1 (2026-09-15)

* chore: rename npm package to serialport-rs by @DragonWork

**Full Changelog**: https://github.com/DragonWork/node-serialport-rs/compare/v0.1.0...v0.1.1

## What's Changed in v0.1.0 (2026-09-14)

* init: first commit by @DragonWork
