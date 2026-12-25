# GoHealth Backend

Enda källan för GoHealths Supabase-backend: migrationer, RLS, RPC:er, Edge Functions, tester och kontrakt. iOS-appen ([gohealth-ios](https://github.com/hannihalabi/gohealth-ios)) och portalen ([gohealth-web](https://github.com/hannihalabi/gohealth-web)) använder den. Ingen annan kopia av SQL-koden ska finnas.

## Läge 2026-12-08

- **Migrationerna = driften.** Alla 53 filer i `supabase/migrations/` har samma versions-id och namn som historiken i driften (projekt `eobycmemrstuivpchqcu`). `20261122112835_patient_account_deletion.sql` (kontoradering i appen) fanns tidigare bara i driften och är nu inlagd med exakt samma text.
- **Schemat = driften.** Ett fingeravtryck av databasen byggd från migrationerna är identiskt med driftens för funktioner, kolumner, policyer, rättigheter, index, triggers och lagringsytor (`scripts/fingerprint.sql`, kontrollerat 2026-12-08, bara läsning).
- **Känd avvikelse, avsiktlig:** `clinical_private.portal_settings.mfa_required` är `false` i driften. Det är lösenordsbetan för testdriften, ägarens beslut 2026-12-08. Migrationerna skapar `true`. **Sätt `true` innan riktiga patientuppgifter hanteras.**
- Driftändringar (`db push`, deploy av funktioner, inställningar) görs bara efter ägarens uttryckliga godkännande. Eftersom versionerna stämmer ska `supabase migration list` visa alla 53 som körda och `db push --dry-run` inget nytt.

## Innehåll

| Sökväg | Vad |
|---|---|
| `supabase/migrations/` | `<version>_<namn>.sql` i driftens ordning. En ändring blir en ny fil med senare id (`supabase migration new <namn>`). Ändra aldrig en fil som har körts i driften. |
| `supabase/functions/` | Edge Functions (`analyze-meal`, `analyze-health`, `leme-chat`). |
| `supabase/tests/` | SQL-regressionstester. Varje fil körs i en transaktion som rullas tillbaka, med syntetiska data. |
| `contracts/rpc.json` | Alla publika funktioner: argument, returtyp, vem som får köra dem och vem som anropar dem (ios, web, edge:…). |
| `contracts/fixtures/` | Verkliga svar på appens anrop, skapade från syntetiska data. iOS-testerna avkodar dem med appens egna typer. |
| `scripts/check-client-calls.mjs` | Kontrollerar att iOS-appen och portalen bara anropar listade funktioner med listade parametrar. |
| `scripts/fingerprint.sql`, `scripts/fingerprint.mjs` | Jämför schemat från migrationerna med en annan databas, till exempel driften. |
| `tests/` | Testkörarna (lokal PGlite, ansluter aldrig till driften). |

## Kör

```sh
npm ci
npm test            # alla migrationer i driftens ordning, alla testfiler och kontrakten
npm run check:ios   # kräver ../gohealth-ios eller GOHEALTH_IOS_DIR
npm run check:web   # kräver ../gohealth-web eller GOHEALTH_WEB_DIR
```

Jämför med driften: kör `scripts/fingerprint.sql` i Supabase SQL Editor (den läser bara struktur), spara resultatet som `prod.json` och kör `npm run fingerprint -- --compare prod.json`. I dag ska enda skillnaden vara `settings portal_mfa_required`.

## Ändra något som apparna använder

1. Skriv en ny migration och tester.
2. Kör `npm run contracts:update` och granska ändringarna i `contracts/`.
3. Gör samma ändring i gohealth-ios och gohealth-web på en gren med **samma namn**. CI i alla tre repos kontrollerar dem mot varandra.
4. Merge backend först, driftsätt med ägarens godkännande, och merge sedan apparna.

En brytande ändring blir en ny funktion med versionsnummer (`_v4` och så vidare). Den gamla ligger kvar så länge installerade appar använder den, minst 90 dagar.

## Gemensamma regler för hälsodata

- **Sömn.** En natt hör till morgonen den slutar: sömn som slutar före kl. 12 räknas till samma dag, i Europe/Stockholm. Känd kantfall: exakt 12:00:00 räknas till samma morgon i översiktens "senaste natt" men till nästa dag i dagssummorna.
- **Steg.** Steg räknas per svenskt kalenderdygn. Appen skickar dygnssummor där Garmin går före telefonen när klockan har burits.
- **Tider och omsändning.** Alla tider skickas som ISO 8601 i UTC. Synken tål omsändning eftersom den nycklas på (patient, `source_id`), och nya dygnssummor ersätter äldre bara om de är nyare.

## Måltidsbilderna (`analyze-meal`)

Appen skickar ett foto, Claude uppskattar maten och patienten justerar innan måltiden sparas på telefonen.

- **`meal.ts`** har instruktionen, formen på svaret och städningen av det: ingen del kan väga in mer fett än den väger, och energin räknas om när den inte går ihop med protein, kolhydrater, fett, fiber och alkohol. Näringsämnena ska vara desamma som i appens `NutrientKind`; kontraktstesterna i båda repona jämför dem.
- **`handler.ts`** har ordningen: inloggning, bild, nyckel, dagskvot (40), modell. Svarar inte den första modellen, eller går svaret inte att läsa, tar nästa i `MODELS` vid. Tiderna ihop måste vara under 150 sekunder, för då bryter Supabase.
- **Loggen** har modell, tid, tokens och typ av fel, aldrig bilden eller maten. Sök på `analyze-meal:` i funktionens logg när en patient säger att det inte gick.
- **Svar till appen:** 400 bilden, 401 inloggningen, 422 avböjd, 429 kvoten, 501 nyckeln saknas, 502 fel hos AI-tjänsten, 503 överbelastad, 504 för långsamt.

`npm run test:meal` testar allt utom själva AI-svaret, utan nätverk.

## AI-analysen (`analyze-health`)

Appen räknar, kriterierna bedömer och AI:n förklarar.

- **`criteria.json`** är listan med gränser, källor och godkända råd. Ett kriterium ändras bara där. `status: proposal` betyder att ingen läkare har godkänt listan än.
- **Nivåer:** `limit` är gränsen för bra och `borderline_from` skiljer "på gränsen" från "behöver förbättras". Den lägsta nivån används bara där forskningen säger vad som är för lite. Kriterier utan `borderline_from` har inga nivåer än.
- **`assess.ts`** jämför värdena med kriterierna. AI:n avgör aldrig om ett mål är nått.
- **`answer.ts`** har instruktionen till Claude och kontrollen av svaret. Claude får värdet och hur det är mot det vanliga ("klart mindre"), inte gränserna, så att varje mening har en siffra. Varje mål som inte nås har ett eget fält i svaret och kan inte utelämnas (högst fyra, i listans ordning). Ett svar stoppas om det har en siffra som inte finns i värdena, säger emot bedömningen eller använder medicinska ord. Då visas en färdig text i stället.
- **Bara påhittade personer.** Testversionen svarar bara för exemplen i `examples.json` och nekar allt annat. Innan riktiga värden tas emot krävs godkända kriterier, samtycke i appen, avtal och konsekvensbedömning, en AI-tjänst inom EU och en egen dagskvot.

`npm run test:analysis` testar allt utom själva AI-svaret, utan nätverk.

## Leme (`leme-chat`)

Leme är coachen i appens flik med samma namn. Frågan går till Claude med samtalet hittills, och med personens egna värden, historik och fotade måltider om hen har godkänt det i appen.

- **`leme.ts`** har instruktionen till Claude, listorna över vad som får följa med och städningen av svaret. `VALUES` är värdena just nu, `DAILY` det som finns per dag (62 dagar) och som snitt per månad (13 månader), `MEAL` och `INTAKE` de fotade måltiderna och jämförelsen med rekommendationen. Allt är heltal under fasta namn, samma som i appens `Leme.swift`. Bilderna skickas aldrig. Appar före build 54 skickar bara värdena. Okända namn och omöjliga värden tas bort. Namn, e-post, provsvar och meddelanden från vården finns inte i listan och ska inte läggas till.
- **Livsstil, inte vård.** Instruktionen förbjuder diagnoser, tolkning av symtom och provsvar och råd om läkemedel, och hänvisar till 1177 och 112.
- **`handler.ts`** har ordningen: inloggning, samtal, nyckel, dagskvot (60, skild från måltidsbilderna), modell. Svarar inte den första modellen tar nästa i `MODELS` vid. Version 2 (dagar, månader och måltider) är i drift sedan 2026-12-25.
- **Inget sparas här.** Databasen har bara tidpunkten för varje fråga i ett dygn. Loggen har modell, tid, tokens och typ av fel, aldrig vad som frågades eller svarades. Anthropic behåller enligt sin standardpolicy anrop i upp till 30 dagar.
- **Innan andra än ägaren och testkontona delar sina värden** krävs avtal och konsekvensbedömning, och ett beslut om en AI-tjänst inom EU, på samma sätt som för `analyze-health`.
- **Svar till appen:** 400 samtalet, 401 inloggningen, 422 avböjd, 429 kvoten, 501 nyckeln saknas, 502 fel hos AI-tjänsten, 503 överbelastad, 504 för långsamt.

`npm run test:leme` testar allt utom själva AI-svaret, utan nätverk.

## CI

`.github/workflows/ci.yml` kör `npm test` och kontrollerar iOS- och webbkoden mot `contracts/rpc.json`. Den använder appgrenen med samma namn som backendgrenen om en sådan finns, annars `main`.
