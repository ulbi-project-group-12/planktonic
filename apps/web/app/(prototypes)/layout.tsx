// Internal prototype and demo routes: 404 unless ENABLE_PROTOTYPES allows them (UL-471). The
// guard sits above every other layout of these routes: AppLayout is a client session gate that
// renders no children on the server, so a notFound() below it would not set the 404 status.
export { PrototypeLayout as default } from '@/_app/layout';
