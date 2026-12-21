// Service handlers must use the framework's H3 instance. The HTTP adapter
// checks instanceof HTTPError, and the host may also install H3 v1.
export { createEventStream, HTTPError } from "h3";
