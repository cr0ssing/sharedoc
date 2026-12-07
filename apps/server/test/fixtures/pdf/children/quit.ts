// A converter child that starts, then exits cleanly (status 0) on the job without answering it.
import { FRAME, onFrame, send } from "./_io.ts";
onFrame(() => process.exit(0));
send(FRAME.ready, 0, {});
