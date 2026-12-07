// A converter child that starts, then dies as soon as it gets the job.
import { FRAME, onFrame, send } from "./_io.ts";
onFrame(() => process.exit(3));
send(FRAME.ready, 0, {});
