/**
 * What the whole bundle, rrweb included, calls by these names is the browser's own, whatever the page
 * puts there later (build.mjs). MooTools and Prototype.js have an Array.from that takes no function
 * and knows no iterator: with the one no snapshot could be taken, with the other no rule was read.
 * MooTools has an Event that takes no name: no page was told of an option chosen or a box ticked.
 */
const { from } = Array;
const { Event } = globalThis;
export { from as "Array.from", Event };
