// The verifier never reads or writes files; ledger code that would is unreachable in the browser.
const no = () => {
  throw new Error("no file system in the browser");
};
export const existsSync = () => false;
export const readFileSync = no;
export const writeFileSync = no;
export const appendFileSync = no;
