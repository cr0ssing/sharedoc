import { useAbout } from "@/lib/about";
import { Basis, Bullets, LegalPage, Operator, Section } from "./legal-text";

const LAST_UPDATED = "21 November 2026";

/**
 * What personal data sharedoc processes, in plain English (Datenschutzerklärung). The controller's
 * details come from IMPRESS_* on the server.
 *
 * Keep this in sync with what the app does: when it starts storing, logging or sharing something new
 * (a new table or column, a cookie or storage key, a third party, a log line with personal data), update
 * this page and LAST_UPDATED.
 */
export function PrivacyPage() {
  // Instances with login providers (AUTH_PROVIDERS) also process account data; the rest stays the same.
  const { auth } = useAbout();
  const accounts = !!auth;
  return (
    <LegalPage title="Privacy policy" subtitle={`Datenschutzerklärung · Last updated: ${LAST_UPDATED}`}>
      <Section title="The short version">
        <Bullets
          items={[
            accounts
              ? "Logging in is optional. Without an account you only need a name to comment, and it can be made up. If you log in, we keep the name, email address and picture your login provider sends, and the list of documents you use."
              : "There are no user accounts. To comment you only need a name, and it can be made up.",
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

      {accounts && <AccountsSection />}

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
        {accounts && (
          <p>
            When you log in, we set the cookie “sd_session” (“__Host-sd_session” on HTTPS). It keeps you
            logged in, can only be read by our server and ends when you log out, when you revoke it in your
            account, or when it has not been used for a while (30 days unless the operator set another time).
            While logging in, a short-lived cookie protects the login against forgery; it is deleted after a
            few minutes. The website also remembers in local storage whether it already offered to add this
            browser’s documents to your account.
          </p>
        )}
        <p>
          The CLI keeps the edit tokens of the documents you uploaded in the folder “.sharedoc” in your home
          directory
          {accounts ? ", and after “sharedoc login” its login token in the file “auth.json” there" : ""}.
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
        {accounts && (
          <p>
            When you log in, your browser goes to the login provider you chose, which then tells us who you
            are. That provider is run by the operator of this instance or by your organisation; its own
            privacy policy applies to what happens there. We don’t send it anything about the documents you
            use.
          </p>
        )}
        <p>We don’t use your data for profiling or for automated decisions about you.</p>
      </Section>

      <Section title="Do you have to give us data?">
        <p>
          No law requires it. Without a name you can’t comment, but it doesn’t have to be your real one. You
          can read documents without commenting.
          {accounts &&
            " Logging in is voluntary; only documents their owners restricted to named people need an account."}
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
          {accounts
            ? "Just write to the email address above. If you have an account, your account page shows your profile, sessions and tokens, and lets you delete the account yourself. For comments made without logging in we can only find your data with your help: please send the link to the document and tell us which comments or documents are yours."
            : "Just write to the email address above. Since there are no accounts, we can only find your data with your help: please send the link to the document and tell us which comments or documents are yours."}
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

/** What an account adds (only shown on instances with login providers). */
function AccountsSection() {
  return (
    <Section title="Logging in (optional)">
      <p>
        On this instance you can log in with a login provider (for example your organisation’s single
        sign-on). sharedoc never sees your password. When you log in, our server stores:
      </p>
      <Bullets
        items={[
          "which provider you logged in with and the ID it gives you there,",
          "your email address and whether the provider confirmed it, your name and your profile picture, as the provider sends them; we refresh them at every login. Your picture is copied to our storage, so other people’s browsers never contact the provider,",
          "when your account was created and when you last logged in,",
          "your sessions in browsers, your CLI logins and the API tokens you create: their name (for sessions a short description of the browser, such as “Chrome on Linux”), when they were created, last used and expire. The tokens themselves are only stored as secure hashes,",
          "while you approve a CLI login: the device name and the IP address it was requested from, so you can check them, for at most 10 minutes,",
          "when you connect an AI app over MCP: the app's name and the address it returns to, for at most 10 minutes while you decide, and then the MCP login it receives, listed with your other logins; for apps that register themselves, their name, return addresses and the IP address they registered from, until they are no longer used,",
          "your list of documents: which documents you own, were added to, opened with an edit link or opened recently, when you last opened each one and what you had seen then (for the “unread” mark), your pins and your personal folders,",
          "the access you were given to documents and by whom, invitations to your email address that wait for your first login, and the access requests you send.",
        ]}
      />
      <p>
        Comments, reactions and your presence in a live review then carry your account name and picture and
        are marked as signed in. Agents you authorise with a CLI login, MCP login or API token comment under
        their own name, “for” your account. The owners of a document you are added to, or ask access to, see
        your name, picture and email address; everyone else who can open the document sees only your name and
        picture.
      </p>
      <p>
        You can see and end your sessions, CLI and MCP logins and API tokens on your account page, and delete
        your account there at any time. Then your account, tokens, folders and document list are deleted, as
        are the documents only you owned. Your comments stay with the documents under your name, but are no
        longer linked to an account. Logging out ends the session in that browser only; your login at the
        provider is not affected.
      </p>
      <Basis>
        Legal basis: Art. 6(1)(b) GDPR, it is needed to provide the account features you chose to use; for the
        IP address of a CLI login request and of an app registration Art. 6(1)(f) GDPR, our legitimate
        interest in protecting your account and the service from abuse.
      </Basis>
    </Section>
  );
}
