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
// Max's login runs through its own web API (israeli-bank-scrapers 6.13+). When that API refuses the request with an HTTP error, answers
// with a challenge instead of JSON, or its start-up call is blocked, Max never judged the password: a wrong password comes back as a normal
// answer (LoginCode 11, reported as INVALID_PASSWORD). So these are site trouble, not refused logins, and must not lock the connection.
export const maxApiTrouble = (msg) => /Max API login (request failed \(\d{3}\)|returned a non-JSON response or challenge|bootstrap is unavailable or blocked)/.test(String(msg || ""));
