import { Basis, Bullets, LegalPage, Operator, Section } from "./legal-text";

const LAST_UPDATED = "20 November 2026";

/**
 * What personal data sharedoc processes, in plain English (Datenschutzerklärung). The controller's
 * details come from IMPRESS_* on the server.
 *
 * Keep this in sync with what the app does: when it starts storing, logging or sharing something new
 * (a new table or column, a cookie or storage key, a third party, a log line with personal data), update
 * this page and LAST_UPDATED.
 */
export function PrivacyPage() {
  return (
    <LegalPage title="Privacy policy" subtitle={`Datenschutzerklärung · Last updated: ${LAST_UPDATED}`}>
      <Section title="The short version">
        <Bullets
          items={[
            "There are no user accounts. To comment you only need a name, and it can be made up.",
            "Documents and their comments can be seen by everyone who has the link (and the password, if one is set).",
            "Documents and comments are kept until their owner deletes them or they expire.",
            "There is no advertising, no tracking and no analytics, and we never sell data.",
          ]}
        />
      </Section>

      <Section title="Who is responsible">
        <p>The controller under the EU General Data Protection Regulation (GDPR) is:</p>
        <Operator show="address" />
        <Operator show="email" />
        <p>Write to this address for any question about your data or to use your rights.</p>
      </Section>

      <Section title="Visiting the website">
        <p>
          To show you a page, your browser connects to our server. Like every web server, it sees your IP
          address and technical details of each request, such as the time, the address asked for and your
          browser version. It needs them to send the answer back to you.
        </p>
        <p>
          sharedoc itself keeps no access logs and doesn’t store IP addresses. To stop people from guessing
          passwords or flooding the server, it counts password attempts and open connections per IP address in
          its memory, only for as long as needed: a minute for password attempts, while you are connected for
          connections. Its error logs contain no IP addresses.
        </p>
        <p>
          The website loads no fonts, scripts or other files from other servers. Connections are encrypted
          (HTTPS).
        </p>
        <Basis>
          Legal basis: Art. 6(1)(f) GDPR, our legitimate interest in a working and secure service.
        </Basis>
      </Section>

      <Section title="Uploading a document">
        <p>
          When you or your AI agent upload a document (with the CLI, the API or the website), our server
          stores:
        </p>
        <Bullets
          items={[
            "its content (HTML or Markdown pages) and every earlier version,",
            "its title and description,",
            "the password, if you set one, only as a secure hash, and when the document expires,",
            "a hash of the secret edit token that lets you change or delete it. The token itself is only given to you.",
            "when it was created and last changed.",
          ]}
        />
        <p>
          The document gets a random, unguessable link. Everyone with this link (and the password, if set) can
          read it and its comments. If a document contains personal data of other people, you as the uploader
          must make sure you are allowed to share it.
        </p>
        <p>
          It is kept until you delete it, or until the expiry date you chose, if any. Then the document, all
          its versions, comments, reactions and webhooks are deleted, at the latest a few minutes after it
          expired.
        </p>
        <Basis>Legal basis: Art. 6(1)(b) GDPR, it is needed to provide the service you asked for.</Basis>
      </Section>

      <Section title="Commenting and reacting">
        <p>When you comment on a document, reply or react with an emoji, our server stores:</p>
        <Bullets
          items={[
            "the name you chose (until you choose one, you appear as “Guest” with an animal),",
            "a random ID your browser created, which marks your comments as yours, so you can edit and delete them,",
            "the text of your comment and the part of the document it refers to,",
            "the time, and whether and by whom a thread was resolved.",
          ]}
        />
        <p>
          Everyone who can open the document sees your name, comments and reactions, including the document
          owner’s AI agents, which read comments through our API. The owner may also have set up a webhook,
          which sends new comments to a server of their choice. What the owner and their agents do with
          comments, for example sending them to an AI provider, is their responsibility.
        </p>
        <p>
          You can edit and delete your own comments at any time from the same browser. Comments are also
          deleted with the document.
        </p>
        <Basis>Legal basis: Art. 6(1)(b) GDPR, it is needed to provide the commenting you use.</Basis>
      </Section>

      <Section title="Reviewing together live">
        <p>
          While you have a document open, your browser keeps a connection to our server. Everyone else viewing
          the document at the same time sees your name and colour, your mouse pointer, what you select, which
          part of the document you are looking at and whom you follow.
        </p>
        <p>
          This is only passed on live and kept in the server’s memory while you are connected, never stored.
        </p>
        <Basis>Legal basis: Art. 6(1)(b) GDPR, it is needed for reviewing together, which you use.</Basis>
      </Section>

      <Section title="Content from other websites inside documents">
        <p>
          A document can show images, videos, styles and fonts from other websites, which its uploader chose.
          Your browser then loads them from those websites, which see your IP address and the time. We have no
          influence on this. Documents can’t load scripts from other websites or open other connections, and
          your browser doesn’t send those websites the address of the document you are reading.
        </p>
        <p>
          The same applies to links in documents: when you follow one, the other website’s privacy policy
          applies.
        </p>
      </Section>

      <Section title="What is stored on your device">
        <p>The website keeps in your browser’s local storage:</p>
        <Bullets
          items={[
            "your chosen name and your random ID (see above),",
            "the edit tokens of the documents you own in this browser, so you can manage them,",
            "your preferences: light or dark theme, whether the comment sidebar is open and cursors are shown.",
          ]}
        />
        <p>
          When you enter the password of a protected document, we set a cookie, “sd_access_” followed by the
          document ID. It proves that you know the password, can only be read by our server and expires after
          30 days. A copy is kept in your browser’s session storage until you close the tab.
        </p>
        <p>
          The CLI keeps the edit tokens of the documents you uploaded in the folder “.sharedoc” in your home
          directory.
        </p>
        <p>
          We use no other cookies, and none for tracking or advertising. Since all of this is strictly
          necessary for features you use, we don’t ask for consent (§ 25(2) no. 2 TDDDG). You can delete it at
          any time by clearing the site data in your browser.
        </p>
        <Basis>Legal basis for using this data: Art. 6(1)(b) GDPR.</Basis>
      </Section>

      <Section title="Who else gets your data">
        <p>
          Only the people and agents who have the link to a document, as described above, and, where we rent
          servers or storage, the hosting provider, bound by a data processing agreement (Art. 28 GDPR). We
          don’t sell or share data with anyone else.
        </p>
        <p>We don’t use your data for profiling or for automated decisions about you.</p>
      </Section>

      <Section title="Do you have to give us data?">
        <p>
          No law requires it. Without a name you can’t comment, but it doesn’t have to be your real one. You
          can read documents without commenting.
        </p>
      </Section>

      <Section title="Your rights">
        <p>Under the GDPR you have the right to:</p>
        <Bullets
          items={[
            "know which data we have about you (Art. 15),",
            "have wrong data corrected (Art. 16),",
            "have your data deleted (Art. 17),",
            "limit how we use your data (Art. 18),",
            "get your data in a common format (Art. 20),",
            "object to uses based on our legitimate interest, for reasons arising from your situation (Art. 21).",
          ]}
        />
        <p>
          Just write to the email address above. Since there are no accounts, we can only find your data with
          your help: please send the link to the document and tell us which comments or documents are yours.
        </p>
        <p>
          You can also complain to a data protection authority (Art. 77 GDPR), for example the one where you
          live or the one responsible for us.
        </p>
      </Section>

      <Section title="Changes">
        <p>We update this page when sharedoc changes. Last updated: {LAST_UPDATED}.</p>
      </Section>
    </LegalPage>
  );
}
