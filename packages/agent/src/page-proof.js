/**
 * What the whole bundle, rrweb included, calls by these names is the browser's own, whatever the page
 * puts there later (build.mjs). MooTools and Prototype.js have an Array.from that takes no function
 * and knows no iterator: with the one no snapshot could be taken, with the other no rule was read.
 */
const { from } = Array;
export { from as "Array.from" };
