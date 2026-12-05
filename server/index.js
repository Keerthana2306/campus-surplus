import { app } from "./app.js";
import { env } from "./lib/env.js";

app.listen(process.env.PORT || 3000, () => {
  console.log(`Campus Surplus listening on ${env.PUBLIC_ORIGIN}`);
});
