import { it } from "vitest";
import { expectCookieRequest } from "./auth.fixture";
import { getProfiles } from "./profiles";

it("retries the profile roster with a refreshed browser token", async () => {
  await expectCookieRequest({ profiles: [] }, getProfiles);
});
