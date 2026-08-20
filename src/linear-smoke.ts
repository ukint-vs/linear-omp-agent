import { getLinearViewer } from "./linear/api.js";

const viewer = await getLinearViewer();
console.log(JSON.stringify({ ok: true, viewer }, null, 2));
