import { Link } from "react-router-dom";

// Public privacy policy for the LUMEN browser extension. Store reviewers
// (Chrome Web Store, addons.mozilla.org) open it logged out, so it is a plain
// static page in English. Keep it in sync with what the extension really does.

const LAST_UPDATED = "December 16, 2026";
/** Shown as the contact address when set; otherwise the in-app feedback is the contact. */
const CONTACT_EMAIL = "";

const sections: { title: string; paragraphs?: string[]; items?: string[] }[] = [
  {
    title: "What the extension does",
    paragraphs: [
      "The LUMEN browser extension notices when you watch a full-length movie (a video longer than 60 minutes) on a website and offers to save it to your LUMEN account: mark it as watched, remind you later, or rate it when the movie ends.",
    ],
  },
  {
    title: "What data is collected and when",
    items: [
      "Nothing is read or sent while you browse normally.",
      'Only after a video longer than 60 minutes is detected, the extension reads the page title (or the movie title from the page\'s structured data) and the site\'s domain name, for example "example.com". The full page address (URL) is never sent.',
      "This title and domain are sent to the LUMEN server to identify the movie.",
      "When you log in, your email and password are sent to the LUMEN server to authenticate you.",
      'When you choose "Mark as watched" or give a rating, that movie and your rating are saved to your LUMEN account.',
    ],
  },
  {
    title: "Where data is stored",
    items: [
      "Your login session, the list of sites where you disabled the extension, and pending reminders are stored locally in your browser.",
      "Movies you mark as watched and rate are stored in your LUMEN account.",
      "Title lookups may be cached on the LUMEN server for up to 24 hours to speed up repeated searches.",
    ],
  },
  {
    title: "Third parties",
    paragraphs: [
      "To identify the movie, the LUMEN server searches The Movie Database (TMDB). If no match is found, the page title and domain may be sent once to an AI provider (Groq) to clean up the title. No data is sold, and none is shared for advertising.",
    ],
  },
  {
    title: "Your control",
    items: [
      "You can disable the extension on any site from its popup.",
      "You can log out at any time; this removes your session from the browser.",
      "Uninstalling the extension deletes all data it stored in your browser.",
    ],
  },
];

export default function ExtensionPrivacy() {
  return (
    <div className="min-h-[100dvh] font-ui text-[#f2ead9]">
      <header className="max-w-2xl mx-auto px-4 sm:px-8 pt-8 pb-6">
        <Link
          to="/search"
          className="font-mono-ui text-[13px] font-bold tracking-[4px] text-[#d9ac54] hover:opacity-80 transition-opacity"
        >
          LUMEN
        </Link>
      </header>

      <main className="max-w-2xl mx-auto px-4 sm:px-8 pb-16">
        <h1 className="text-[26px] sm:text-[30px] font-bold leading-tight mb-2">
          Browser extension privacy policy
        </h1>
        <p className="font-mono-ui text-[11px] tracking-[1.5px] uppercase text-[#8f8574] mb-10">
          Last updated: {LAST_UPDATED}
        </p>

        {sections.map((section) => (
          <section key={section.title} className="mb-8">
            <h2 className="text-[17px] font-semibold text-[#d9ac54] mb-3">
              {section.title}
            </h2>
            {section.paragraphs?.map((text) => (
              <p
                key={text}
                className="text-[14.5px] leading-relaxed text-[#c9c0ac] mb-3"
              >
                {text}
              </p>
            ))}
            {section.items && (
              <ul className="flex flex-col gap-2 pl-5 list-disc marker:text-[#d9ac54]/70">
                {section.items.map((text) => (
                  <li
                    key={text}
                    className="text-[14.5px] leading-relaxed text-[#c9c0ac]"
                  >
                    {text}
                  </li>
                ))}
              </ul>
            )}
          </section>
        ))}

        <section className="mb-8">
          <h2 className="text-[17px] font-semibold text-[#d9ac54] mb-3">
            Contact
          </h2>
          <p className="text-[14.5px] leading-relaxed text-[#c9c0ac]">
            Questions about your data? Use the feedback option in LUMEN
            {CONTACT_EMAIL ? (
              <>
                {" "}
                or email{" "}
                <a
                  href={`mailto:${CONTACT_EMAIL}`}
                  className="text-[#d9ac54] underline underline-offset-2"
                >
                  {CONTACT_EMAIL}
                </a>
              </>
            ) : null}
            .
          </p>
        </section>
      </main>
    </div>
  );
}
