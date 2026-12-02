import { Config } from "effect";

/** The API port: OBSERVATORY_API_PORT, else PORT, else 4890. */
export const apiPortConfig = Config.String("OBSERVATORY_API_PORT").pipe(
  Config.orElse(() => Config.String("PORT")),
  Config.withDefault("4890"),
);
