// Three variants of the Hopper marketing landing page, switchable via `?variant=`, on the existing `/` route.
import * as React from "react";

import { LandingPrototype } from "./_prototype/landing-prototype";

const Page = () => (
  <React.Suspense fallback={null}>
    <LandingPrototype />
  </React.Suspense>
);

export default Page;
