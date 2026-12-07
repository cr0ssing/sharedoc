// A converter child that starts, then never answers.
import { FRAME, onFrame, send } from "./_io.ts";
onFrame(() => {});
send(FRAME.ready, 0, {});
setInterval(() => {}, 1000);
