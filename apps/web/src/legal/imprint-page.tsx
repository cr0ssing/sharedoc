import { useAbout } from "@/lib/about";
import { External, LanguageBlock, LegalPage, Operator, Section } from "./legal-text";

const AGPL = "https://www.gnu.org/licenses/agpl-3.0.html";

/**
 * The Impressum required by § 5 DDG, in German (binding) and English. The operator's details come from
 * IMPRESS_NAME, IMPRESS_ADDRESS and IMPRESS_EMAIL on the server. Adapted from the music-app.
 */
export function ImprintPage() {
  const { sourceUrl } = useAbout();
  return (
    <LegalPage title="Impressum" subtitle="Legal notice">
      <LanguageBlock label="Deutsch" lang="de">
        <Section title="Angaben gemäß § 5 DDG">
          <Operator show="address" lang="de" />
        </Section>
        <Section title="Kontakt">
          <Operator show="email" lang="de" />
        </Section>
        <Section title="Inhalte von Nutzern">
          <p>
            Die Dokumente, Kommentare und Namen auf sharedoc werden von Nutzerinnen und Nutzern hochgeladen
            und geschrieben. Für sie ist verantwortlich, wer sie eingestellt hat. Wir prüfen sie nicht vor der
            Veröffentlichung und machen sie uns nicht zu eigen.
          </p>
          <p>
            Als Hostingdienst sind wir für diese fremden Inhalte nach Art. 6 der Verordnung (EU) 2022/2065
            (Digital Services Act, DSA) nicht verantwortlich, solange wir keine Kenntnis von rechtswidrigen
            Inhalten haben. Zu einer allgemeinen Überwachung sind wir nach Art. 8 DSA nicht verpflichtet.
          </p>
          <p>
            Wenn Sie auf rechtswidrige Inhalte stoßen, schreiben Sie uns bitte an die oben genannte
            E-Mail-Adresse, mit dem Link zum Dokument und einer kurzen Begründung. Wir prüfen jeden Hinweis
            umgehend und entfernen rechtswidrige Inhalte. Die E-Mail-Adresse ist auch unsere zentrale
            Kontaktstelle für Behörden und Nutzer nach Art. 11 und 12 DSA, auf Deutsch oder Englisch.
          </p>
        </Section>
        <Section title="Haftung für eigene Inhalte">
          <p>
            Die Inhalte unserer eigenen Seiten wurden mit größter Sorgfalt erstellt. Für die Richtigkeit,
            Vollständigkeit und Aktualität der Inhalte können wir jedoch keine Gewähr übernehmen. Für eigene
            Inhalte sind wir nach den allgemeinen Gesetzen verantwortlich.
          </p>
        </Section>
        <Section title="Haftung für Links">
          <p>
            Unser Angebot und die geteilten Dokumente können Links zu externen Webseiten Dritter enthalten,
            auf deren Inhalte wir keinen Einfluss haben. Deshalb können wir für diese fremden Inhalte auch
            keine Gewähr übernehmen. Für die Inhalte der verlinkten Seiten ist stets der jeweilige Anbieter
            oder Betreiber der Seiten verantwortlich. Bei Bekanntwerden von Rechtsverletzungen werden wir
            derartige Links umgehend entfernen.
          </p>
        </Section>
        <Section title="Quellcode">
          <p>
            sharedoc ist freie Software unter der{" "}
            <External href={AGPL}>GNU Affero General Public License v3</External>. Den Quellcode finden Sie
            unter <External href={sourceUrl}>{displayUrl(sourceUrl)}</External>.
          </p>
        </Section>
        <Section title="Werbung">
          <p>
            Der Nutzung von im Rahmen der Impressumspflicht veröffentlichten Kontaktdaten durch Dritte zur
            Übersendung von nicht ausdrücklich angeforderter Werbung und Informationsmaterialien wird hiermit
            ausdrücklich widersprochen. Die Betreiber der Seiten behalten sich ausdrücklich rechtliche
            Schritte im Falle der unverlangten Zusendung von Werbeinformationen, etwa durch Spam-Mails, vor.
          </p>
        </Section>
      </LanguageBlock>

      <LanguageBlock label="English" lang="en">
        <Section title="Information according to § 5 DDG">
          <Operator show="address" />
        </Section>
        <Section title="Contact">
          <Operator show="email" />
        </Section>
        <Section title="Content by users">
          <p>
            The documents, comments and names on sharedoc are uploaded and written by its users. Whoever
            posted them is responsible for them. We don’t check them before they are published and don’t adopt
            them as our own.
          </p>
          <p>
            As a hosting service, we are not liable for this third-party content under Art. 6 of Regulation
            (EU) 2022/2065 (Digital Services Act, DSA) as long as we have no knowledge of illegal content.
            Under Art. 8 DSA, we are not obliged to monitor it in general.
          </p>
          <p>
            If you come across illegal content, please write to the email address above, with the link to the
            document and a short explanation. We check every notice promptly and remove illegal content. This
            address is also our single point of contact for authorities and users under Art. 11 and 12 DSA, in
            German or English.
          </p>
        </Section>
        <Section title="Liability for our own content">
          <p>
            The content of our own pages has been created with the utmost care. However, we cannot guarantee
            that it is correct, complete and up to date. We are responsible for our own content under the
            general laws.
          </p>
        </Section>
        <Section title="Liability for links">
          <p>
            Our service and the shared documents may contain links to external websites of third parties, on
            whose content we have no influence. Therefore, we cannot accept any liability for this third-party
            content. The respective provider or operator of the linked pages is always responsible for their
            content. As soon as we become aware of infringements, we will remove such links immediately.
          </p>
        </Section>
        <Section title="Source code">
          <p>
            sharedoc is free software under the{" "}
            <External href={AGPL}>GNU Affero General Public License v3</External>. You can find its source
            code at <External href={sourceUrl}>{displayUrl(sourceUrl)}</External>.
          </p>
        </Section>
        <Section title="Advertising">
          <p>
            We hereby expressly object to the use of the contact details published in the context of the
            imprint obligation for sending unsolicited advertising and information material. The operators of
            these pages expressly reserve the right to take legal action in the event of unsolicited
            advertising, such as spam emails.
          </p>
          <p className="text-sm text-muted-foreground">
            This English version is a translation for your convenience. Only the German version is legally
            binding.
          </p>
        </Section>
      </LanguageBlock>
    </LegalPage>
  );
}

/** `github.com/owner/repo` for `https://github.com/owner/repo`. */
function displayUrl(url: string) {
  return url.replace(/^https?:\/\//, "").replace(/\/+$/, "");
}
