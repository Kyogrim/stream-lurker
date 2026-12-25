// The last save of a quit, and the question when it did not land. Tested in
// test/main-quit-save.test.js.
//
// Why: the result of that save was dropped. With config.json held by a backup,
// sync or antivirus program for longer than the retries wait, or the disk
// full, Quit ended the app, and everything since the last good save went with
// it without a word.
//
// Asked once per quit: another box only follows a Try again that failed. While
// one is open the quit is called off, so the app runs on and the minute flush
// keeps trying.

// A box Windows cannot show answers at once, as if it had been closed, which
// means Try again. Nobody clicks this fast, so a run of those ends the
// question: the app must always be able to quit.
const UNSEEN_MS = 100;
const UNSEEN_LIMIT = 5;

// persist()  before-quit's save, flags and cookies included
// save()     writes what is not on disk yet
//            Both answer true when nothing is left to lose.
// ask({ signal, installing })  the message box; resolves to true for Try
//            again (closing it, or `signal`, means that too), false for going
//            ahead without saving
// quit()     app.quit()
function createQuitSave({ persist, save, ask, quit, onError = () => {}, now = Date.now }) {
  let question = null; // resolves when the open question is settled
  let box = null; // aborts the message box on screen
  let settled = false; // the next quit has had its question
  let silent = false; // too late for one, see neverAsk

  async function untilSettled(installing) {
    let unseen = 0;
    while (unseen < UNSEEN_LIMIT) {
      box = new AbortController();
      const shownAt = now();
      if (!await ask({ signal: box.signal, installing })) return;
      unseen = now() - shownAt < UNSEEN_MS ? unseen + 1 : 0;
      if (save()) return;
    }
  }

  // Resolves once everything is on disk or the user goes ahead without it. A
  // quit and an install that both wait share one question.
  function settle(installing) {
    if (!question) {
      question = untilSettled(installing)
        .catch(onError) // could not ask, and must not keep the app from closing
        .finally(() => { question = null; });
    }
    return question;
  }

  return {
    // The before-quit listener. Refuses the quit while its question is open.
    beforeQuit(event) {
      // Refused before it got here: showDashboard() asking Electron whether a
      // quit is running (see dashboard-window.js). Nothing is ending.
      if (event.defaultPrevented) return;
      if (question && !silent) {
        // Quit again, with the box perhaps behind other windows. Same as Try
        // again: it saves and quits, or a new box opens in front.
        event.preventDefault();
        box.abort();
        return;
      }
      const saved = persist();
      if (saved || settled || silent) {
        // For this quit only: a window can still call it off, and the next one
        // may have new things to lose.
        settled = false;
        return;
      }
      event.preventDefault();
      settle(false).then(() => {
        settled = true;
        quit();
      });
    },

    // Before quitAndInstall, which starts the installer and only then quits:
    // once it installs, the installer ends this process, open box or not. The
    // save goes first: a quit's box can still be open after a later one landed.
    async beforeInstall() {
      if (!save()) await settle(true);
    },

    // Windows is ending the session, or the installer is running: the process
    // is about to be killed, so the save is tried and nothing is asked.
    neverAsk() { silent = true; },

    get asking() { return !!question; },
  };
}

module.exports = { UNSEEN_MS, UNSEEN_LIMIT, createQuitSave };
