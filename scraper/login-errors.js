// An empty or non-JSON reply to the very first request, ValidateIdData (Isracard and American Express), means the bank's bot protection had
// not let the page through yet: only the ID number was checked, the password was not sent. israeli-bank-scrapers reports such a reply as
// "GENERAL_ERROR: fetchPostWithinPage parse error: <error>\n<stack>, url: <the request's address>, data: ...", so the address right after "url: " is the
// request that failed. The rest of the message (the network summary added in server.js) also names ValidateIdData, so it must not be searched.
export const emptyReply = (e) => {
  const m = /fetch(?:Post|Get)WithinPage parse error:[\s\S]*?, url: ([^\s,]+)/.exec(String(e && e.message));
  return !!m && /[?&]reqName=ValidateIdData(?![\w])/.test(m[1]);
};
// The bank's bot protection (Radware Bot Manager, used by Max) sends the browser to its "prove you are not a robot" page instead of the
// login page: its address carries ssk=botmanager_support@radware.com. The login form never opened, so the password was not sent.
export const isBotCheck = (url) => /[?&]ssk=botmanager_support(@|%40)radware\.com/i.test(String(url || ""));
