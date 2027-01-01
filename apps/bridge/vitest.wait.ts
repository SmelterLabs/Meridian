import { vi } from "vitest";

// Vitest gives `vi.waitFor` one second unless told otherwise. These tests start real programs, and a computer
// running several suites at once can take longer to answer. A condition that holds still returns at once.
const waitFor = vi.waitFor;
vi.waitFor = (callback, options = 10_000) => waitFor(callback, options);

// A terminal start carries this computer's own Rust compiler wrapper. A developer's must not change what a test sees.
delete process.env.RUSTC_WRAPPER;
