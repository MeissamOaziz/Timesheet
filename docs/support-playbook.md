# PunchClock Crew support playbook

Read this before answering any support ticket. It records what the product does today, how past
tickets were diagnosed, and the traps already hit. Keep it current: whenever a customer-visible
feature ships or a ticket teaches something, add it here in the same change.

## Brand (since 2026-11-04)

The product is **PunchClock Crew**. It was called PunchClock Pro until 2026-11-04, so a customer's older emails, screenshots and invoices may still say "PunchClock Pro": same product. Use "PunchClock Crew" in every reply and draft. Support replies come from "PunchClock Crew Support". The employee phone app is also called PunchClock Crew (iPhone and Android, early testing only: do not promise a release date). If an instruction elsewhere in your prompt still says "PunchClock Pro", this section wins.

## Ground rules

- Drafts carry no signature (the mail alias appends one). Interactive sessions never send customer email:
  they draft and the owner reviews and sends. Automated triage follows its own prompt and drafts
  everything it is not explicitly allowed to send.
- Reply in the customer's language (French or English).
- Account deletion requests (public page: punchclock.ca/delete-account.html; the phone apps link to it). NEVER delete
  anything yourself and never promise a date shorter than the page's 30 days. Check that the request comes from the
  email address of the account it names; if it does not, say kindly that we can only act on a request sent from the
  account's own address. Then flag it to the owner as ACCOUNT DELETION REQUESTED with who asked and which kind of
  account (employee login, co-admin or manager, or the whole owner account), and answer that the request is
  received and will be confirmed when done. An employee's punches, time off and schedule stay in the employer's
  account (the employer's work records): tell the employee to ask their employer for those. An owner should export
  what they need first; a deleted account cannot be restored.
- We sell software, never hardware (owner's rule, 2026-11-23). Never write a feature so that it reads as an
  object we hand over: not "clock-in tablet with PIN", "terminal included", "Tablette de pointage avec NIP" or
  "terminal de pointage inclus". Always say whose device it is: "PIN clock-in on your own tablet or computer",
  "vous configurez votre propre tablette ou ordinateur comme kiosque de pointage avec NIP". Whenever you give
  prices, add one plain sentence: the customer uses a tablet, computer or phone they already have; we do not
  sell, lend or supply devices. If someone asks us to send or include a tablet, say so kindly and tell them any
  old or used Android or Apple tablet or phone, or a computer, with a browser works. Never say we will supply
  devices later.
- Pricing, setup and support hours (owner's rules, 2026-12-23).
  - No discounts, volume or annual. The prices are the ones on the website (the plan table below), the same for
    every company size. Asked for a discount, a volume or annual price, a quote or a proposal, answer with the
    public price of the plan that fits. Never promise a custom or written quote, a proposal or a follow-up on
    pricing.
  - No setup service and no setup, installation or onboarding fee: customers set PunchClock up themselves, on their
    own devices.
  - If a customer insists that a person help physically with the kiosk setup, first strongly suggest the self-serve
    path with exact steps: Sites, Kiosk Shortcut, "Copy link" (or the QR code), open it on the device; or the Admin
    app (www.punchclock.ca/app/admin), More, "Use this device as a kiosk"; and email support to walk them through
    it. Only if they still insist, a person on site can be offered at $175/h (no date or person promised; the owner
    arranges it).
  - Support is always available by email and generally answers within 1 hour ("generally", never a guarantee). An
    open question still gets the "within 24 hours" acknowledgement.
- Phone calls (owner's rule, 2026-11-16). Never refuse a call, and never write that we prefer email, that we
  reply by email only, or anything else about how we would rather be contacted. Still answer the question
  as fully as possible by email in the same reply: the call comes on top of the answer, never instead of it.
  A call is wanted when the customer asks to be called or to speak with someone, gives a phone number so we
  can reach them, or accepts a call we offered. Offer one yourself when email is clearly not getting there:
  a second follow-up on the same question, a need we still do not understand, a prospect deciding whether we
  fit. In the reply, say we will gladly call, repeat the number they gave (or ask for one) and ask what time
  suits them; never promise an exact time or day. Only the owner makes calls, so he must know every time:
  the summary email's subject and first line start with "CALL REQUESTED", followed by the name, company,
  number, language, plan or prospect, and what the call should cover. Never file a call request under
  "optional" or "nothing needed".
- Before trusting a triage summary, check whether a draft or reply already exists in that thread and
  when it was written. A concurrent session may already have changed the facts (a customer once got a
  "not a feature yet" reply on the day the feature shipped).
- Check recent commits and the live product before saying a feature does not exist. Features land
  often, and this document may lag a day.
- Prefer the in-app Message centre (the bell) for announcing updates over emailing every customer.
- Editing a customer's punch rows is never a routine fix. Find the cause, then draft the reply and
  put the exact row and the correction in the summary email for the owner to approve. If a fix is made
  in an interactive session, say in the draft what was changed.
- If a ticket reveals something this playbook does not cover (a new cause, a feature question, a
  trap), add a short "Playbook suggestion:" line to the summary email so it can be added.

## Employees list: new layout (once released; check that a row ends with "Edit" and three dots)

Nothing was removed and nobody's rights changed; things moved. A customer who still sees the old list needs to reload the
page (tablets update by themselves). The how-to videos still show the old list until they are recorded again.

- **A row now shows:** initials in a coloured circle (or the photo), the name with the employee code and department under
  it, the site, the PIN, Phone clock-in, the status, then **Edit** and **three dots**.
- **"Where are Delete, Deactivate and Send report?"** Behind the three dots at the end of the row (French: Envoyer un
  rapport, Désactiver or Activer, Supprimer). A manager gets no Delete, as before, and Deactivate still follows the
  owner's switch.
- **"Where is the Show button for the PIN?"** The PIN is four dots with an eye beside it: click the eye and the PIN shows
  for 8 seconds.
- **"Where are the Department and Code columns?"** Under the name. The department filter is still there ("Department:
  All"), and the search box also finds a code. The list sorts by name, site or status, no longer by department.
- **Ticked rows:** a dark bar with Send report, Deactivate, Invite to phone clock-in, then **More** (Activate, Enable or
  Disable remote clock-in, Delete) and Clear.
- **PIN cards** is at the top right, beside **Add employee**. It still prints the people shown by the search and filters.
- **The number beside "Employees"** is how many people are in the list; it reads "2 of 6" while a search or filter is on.
- **The "Phone" column is now called "Phone clock-in"** (Pointage par téléphone). Same states, same links.
- **On a phone:** one short row per person (name, site, department, phone clock-in state). Tap a row to open it: PIN,
  code, phone clock-in, **Edit**, **Send report** and the three dots. The filters are behind the funnel button and PIN
  cards is the printer button, both beside the search box. There are no tick boxes on a phone: to act on several people
  at once, use a tablet or a computer.

**The Add / Edit employee window (new look).** Same fields, same rules, nothing removed; what it saves is unchanged.
- **Cancel and Save stay at the bottom** while the form scrolls. The X at the top right closes it too.
- **"Where is Enable email?"** It is the first switch under the heading **Email and phone clock-in**, now called
  **Email their hours each pay period** (French: Envoyer ses heures par courriel à chaque période de paie). It works
  as before: switch it on, and the **Email address** box, the portal invitation and Remote clock-in appear under it.
  An employee still needs it on, with an address, to be invited to the portal or to phone clock-in.
- **"The orange box that said Toggle ON is gone."** Yes, on purpose; the switch itself is what to press.
- **"Where are Promote and Availability?"** Bottom left of the window, as plain text buttons: **Availability** and
  **Promote to manager** (it reads **Demote** or **Cancel invitation** when that applies). On a phone they are at the
  end of the form, above Cancel and Save. Both show only when editing, and Promote only for owners and admins.
- **PIN:** the **eye** inside the PIN box shows what is typed; it hides again by itself after 8 seconds and when the
  window closes. **Random** still fills a new PIN.
- **Photo:** the round spot beside the name. Click it (or **Add photo** / **Change photo**) to choose a picture. With
  no photo it shows the person's initials.
- **Fixed paid time per shift** is under the heading **Pay**, at the end of the form.
- Button and label capitals changed (Send invitation, Resend invitation, Revoke access, Remote clock-in, No site
  assigned). Older answers and videos may still show the old spelling or the old window: same thing.
- **Tablet and half-width window:** the list now fits without scrolling sideways.

## What changed from 2026-12-15 to 2026-12-23 (read first: the short list, with where the details are)

Same rule as below: if a ticket sounds like one of these, say what changed, then what to do.

| Since | What is new | A customer may say | Answer, and where to read more |
|---|---|---|---|
| 12-23 | Fourth switch under "What managers can do": **Managers can add or deactivate employees** (on by default) | "Can I stop my managers from adding or removing employees?" | Yes: Settings > Managers and alerts, switch it off, Save changes. See "What managers can do" |
| 12-23 | One employee at two sites or more, **Also works at** (Growth and up, and the first 14 days) | "Can the same person punch at both shops?" | Yes, one record and one PIN. See "One employee at two sites or more" |
| 12-21 | **Fixed paid time per shift** now shows for every employee. Before, the row was missing for anyone whose email option was off | "I don't see the option for this one employee" | Reload the page (the update arrives by itself), open the employee again. Still missing on Growth or above: flag POSSIBLE REGRESSION |
| 12-21 | Report numbers: Reg Hours, Total Hours, inactive employees | "My totals changed" | See the next section |
| 12-20 | Account on hold after a failed payment: billing link by email | "I can't sign in to pay" | See "Account on hold after a failed payment" |
| 12-19 | Clock-in tablets can need the owner's approval (**Only approved tablets can clock people in**) | "The tablet says it is not approved" | Sites, Kiosk Shortcut, approve the tablet by matching its code |
| 12-16 | The first three manager switches: Clock In/Out, add punches, edit or delete punches | "Can I stop my managers from changing punches?" | See "What managers can do" |
| 12-15 | The two phone apps are in the stores (paid plans only) | "Do you have an app?" | See "Phone apps" under "How punching works" |
| 12-15 | Employee availability is a switch, off by default | "Employees no longer see Availability" | See "Employee availability is a switch" |

**QuickBooks:** there is no direct QuickBooks connection to offer yet. Say it is something we are working on, give no date, and
offer what works today: the Excel or CSV export and the end-of-period hours email. Note who asked in the summary email.

## Time zones, British Columbia and Alberta (once released; check that Settings shows "Time zone")

BC (UTC-7) and Alberta (UTC-6) stopped changing their clocks on 2026-11-01. Each company has one time zone, chosen at sign-up and in
Settings, Company. Phone clock-ins, emails, alerts and calendar links use it. Tablets show their own local time, corrected in BC and Alberta once the
company's zone is set. Times typed by an admin are read in the company's zone, wherever the admin is.

| What the customer says | What to do |
|---|---|
| "Phone punches are one, two or three hours off" | The company is probably still set to Eastern, the old default. Settings, Company, Time zone. New phone punches are right from then on. Punches already recorded keep their time: the owner corrects them in Activity |
| "Does it work with the end of the time change in BC or Alberta?" | Yes. Choose the province once, nothing to do twice a year. Southeastern BC (Cranbrook, Golden) follows Alberta |
| "What is the yellow time zone notice?" | The company is still on Eastern, the old default, and the owner's device is elsewhere. Choose where the team works, or "Eastern is right" |
| "We have sites in two provinces" | One zone per company for now. Tablets still record their own local time; phone punches use the company's zone. Log it as a feature request |

## What changed on 2026-12-21 (report numbers: Reg Hours, Total Hours, inactive employees)

Same rule as above: if a ticket sounds like one of these, say what changed, then what to do. If the number is still
wrong after the explanation, flag "POSSIBLE REGRESSION: <the change>" with the employee, the period and the report.

| What the customer says | What changed | What to do |
|---|---|---|
| "Why did my Reg Hours number change?" / "The totals are lower than last week" / "Reg plus OT used to be too high" (companies that track overtime) | In Reports, each employee total and each site total now shows only the **regular** hours under **Reg Hours**. Before, that cell showed the full total, so adding Reg Hours and OT Hours counted the overtime twice. A new **Total Hours** column is the **last** column on screen and in the CSV, Excel and PDF exports (it reads "Total Hrs" in the PDF). On a phone, each report card shows Regular, Overtime and Total. No existing column moved, so a spreadsheet import that reads columns by position keeps working. The hours themselves did not change | Tell them the old number was the total and it is now in Total Hours. Reg Hours + OT Hours = Total Hours. If a spreadsheet they built reads the old Reg Hours total as the full total, point it at the new last column |
| "Reports look the same but I see no Total Hours column" | Companies that do **not** track overtime see no change: same columns, same numbers. Total Hours only appears when overtime tracking is on (Settings, Pay and hours) | Ask whether overtime tracking is on. Without it, Reg Hours already is the total |
| "Two employees have the same name at different sites and the site total looks wrong" | Each site total and the overall total now count each person once, at their own site. Before, a later site total could include the other person's hours | Ask them to refresh and run the report again. If a total is still off, send the two employees, the sites and the period |
| "The paid break does not match the payroll email" / "Reports and the email differ by a few minutes" (punch rounding on, paid break) | The paid minutes of a break now follow the **rounded** punch times in Reports and in Activity, like the payroll email and the employee portal, so Reports match the payroll email to the minute. The break length shown is still the time actually taken | Check that punch rounding is on (Settings, Pay and hours). A difference that remains after this change: flag POSSIBLE REGRESSION with the employee and the day |
| "I cannot delete an employee" / "Delete failed: still linked to other records" | Until the end of December 2026 the delete was refused when one of the employee's punches came from an approved missed punch request. Fixed: the delete now works | For someone who left, suggest the three dots on their row, then **Delete**, then **"No longer works here"** (Ne travaille plus ici): they become inactive, cannot clock in, free their seat, and their hours are kept. Delete removes their punches for good |
| "A deactivated employee appeared in my report" / "Someone I removed is ticked in Reports" | A deactivated employee who clocked in during the report period is now added to the report automatically, ticked, marked **(inactive)**, with a note naming them above the report. This way their paid hours are not left out by mistake. Managers only see people from their own sites | Untick them to leave them out; a person who is unticked stays out. Nothing is reactivated and nothing is deleted. If they did not expect the person to have hours in that period, open Activity for that employee and check the punches |
| "My Hours in the employee portal shows no Overtime card" (companies that do not track overtime) | In the employee portal, **My hours** no longer shows an Overtime card when the company does not track overtime. Regular equals Total | Normal. If the employee should see overtime, the company must turn on overtime tracking (Settings, Pay and hours) |

## What changed on 2026-11-28 (Activity "By shift", new home page)

Same rule as the section below: a ticket that matches one of these is probably about the change. Put
"POSSIBLE REGRESSION: <the change>" first in the digest entry when it could be a fault.

| What the customer says | What changed | What to do |
|---|---|---|
| "My Activity log looks different" / "Where is the list of punches?" / "I cannot tick punches to delete them any more" | Activity now opens on **By shift**: one row per clock-in and clock-out, grouped by day, with the hours worked out. Nothing was removed | The switch above the table has two choices: **By shift** and **Every punch**. **Every punch** is the table as it always was (tick boxes, Reassign Site, Delete Selected, Edit, Delete). The choice is remembered in that browser |
| "Activity looks different" / "Where is the Filter button?" / "Where did Delete go?" (new look, 2027-01-02) | Same screen, same actions, new layout. The title is **Activity** with the dates shown under it. **By shift / Every punch**, Refresh (round arrows), **Map** and **Add punch** sit at the top right. The filters are on one line (pay period with its arrows, the two dates, employee, site, label; the company list shows only with several companies) and apply as soon as they change, so there is no Filter button any more. On a phone the filters are behind the funnel button. The four figures are one strip. Each row shows the person's initials, with Site and Label in their own columns | In **Every punch**, each row has **Edit** and three dots: the dots hold **Delete** (and **View location** when the punch has one). Ticking rows shows a navy bar with Reassign Site, Delete Selected and Clear. In **By shift**, a time is still a button that opens Edit, and **Add clock-out** / **Add clock-in** is a link at the end of the row. On a phone each shift or punch is one short row; in Every punch the three dots hold Edit and Delete. Hours and what is stored are unchanged |
| "Reports looks different" / "Where are Previous Period and Next Period?" (new look, 2027-01-02) | Same report, same numbers, same exports. The filters are on one line: the period list with an arrow on each side (previous and next pay period), the two dates, site, label (the company list shows only with several companies), a **Current Period** link and **Generate**. On a phone the dates, site and label are behind the funnel button. The people to include are listed in columns. The figures are one strip. Clock-in and clock-out times are no longer green and red | The arrows replace the Previous Period and Next Period buttons; Current Period is the link beside Generate. Nothing in the hours, totals, Excel, CSV or PDF changed. The automatic payroll summary box is the same, with its three choices on one row |
| "The Dashboard looks different" (new look, 2027-01-02) | Same information, new layout: today's date under the title, Refresh is the round-arrows button, each site has its five figures in one strip (a green dot beside Clocked in now when someone is in, an amber dot beside Off today when someone is away), and people show with their initials. Recent activity says Today or Yesterday instead of the full date | Nothing to do. The hours are worked out exactly as before |
| "The side menu turned navy" / "Can I get the light menu back?" / "Where is dark mode?" (new look, 2027-01-02) | The side menu is navy by default. The moon (or sun) button at the top right opens an **Appearance** box with two choices: Theme (Light or Dark) and Side menu (Navy, or Light to match the page). Each choice is kept on that device and browser only, so every person and every computer can differ | Click the moon or sun button, then pick Light under Side menu. On a phone, and on the sign-in and clock-in screens, the button still just switches light and dark; the phone menu did not change |
| "Sites, Time Off or Schedule look a bit different" (new look, 2027-01-02) | Small tidy-up only. Sites: the Kiosk Shortcut button is a plain white button beside Edit and Delete (it was blue and purple), same window behind it. Time Off: the four figures are one strip, with an amber dot when someone is off today or a request waits. Schedule: round initials, and Copy last week, Send schedule, Add email and Clear week under each name are plain text links instead of small coloured pills | Nothing moved and nothing works differently |
| "The employee portal looks different" / "My phone clock-in page changed colour" (new look, 2027-01-02) | Colours and letters only: the portal (schedule, hours, time off, phone clock-in) now uses the same navy and amber look as the rest of PunchClock Crew. The main button is navy in the light theme and amber in the dark theme. Nothing moved, every button does what it did, and the moon or sun button still switches light and dark. |
| "Your emails look different" / "Is this email really from PunchClock Crew?" (new look, 2027-01-02) | Yes. The emails PunchClock Crew sends (sign-up and sign-in codes, invitations, weekly schedule, welcome emails, payroll period report, alerts) now use navy instead of light blue for the name at the top, the code box and the buttons. Same sender, same links, same text. The help videos in Help and on the guide pages were re-recorded in the new look as well. |
| "It says No clock-out" / "What is the Add clock-out button?" | A clock-in with no clock-out after it, older than the company's forgotten clock-out limit (Settings, Managers and alerts; 14 hours unless changed), shows **No clock-out** and an **Add clock-out** button. The button opens the normal Add Punch window with the person, the day and OUT already chosen (Starter and up, as before; managers only at their own sites) | They type the time and save. A recent open shift shows **Working now** instead and needs nothing. **No clock-in** with **Add clock-in** is the mirror case: a clock-out with no clock-in before it in the dates shown |
| "An overnight shift shows no hours" / "Someone clocked in Friday and out Monday, why is nothing paid?" (since 2026-12-10) | Shifts past midnight count on the day they started, in Reports, the portal and both payroll emails; a shift starting on the last evening of a pay period counts in that period. A clock-out on a LATER day more than the forgotten clock-out limit after the clock-in (14 hours unless changed) is treated as a forgotten clock-out closed days later: the clock-in shows open, nothing is paid for it, and the payroll summary lists the person under "check before you run payroll" (owner decision: flagged, not paid, until corrected) | Edit the punches: add the real clock-out on the right day (and the real clock-in for the later day). A real long overnight shift longer than the limit needs the limit raised in Settings, Managers and alerts |
| "Our accountant did not get the payroll summary" / "The test email went only to one person" (since 2026-12-22) | The automatic period emails now keep a delivery record per person and period. A report missed at its hour (an outage on our side) still goes out within 72 hours. A failed email is retried at the next hourly runs, up to 4 tries, never twice to the same person. An address the mail provider refuses is not retried, and the PunchClock team is told. "Send a test" on a recipient now goes to that recipient only, with [TEST] in the subject, for the last closed period in the company's time zone | Check the address in Reports, Payroll recipients, and use its Test button. If the address is right and nothing arrived, ask the team: the delivery record shows whether it was sent, is being retried or was refused |
| "No clock-in" on the first day of the dates shown, or "No clock-out" on the last day, for someone who works nights | The shift crosses the edge of the date range, so its other half is outside what is shown | Widen the dates by a day. Nothing is missing |
| "The hours in By shift are not the hours on my report" | By shift pairs punches the same way as Reports (company rounding, a lunch break or a label switch stays inside one shift, the paid part of a break counts). It shows no overtime split and no evening hours, and a shift still open counts up to now | The report and the emailed period summary are the payroll figures. If a finished shift really differs from its report rows, flag it POSSIBLE REGRESSION with the employee and the day |
| "How do I change a time in By shift?" | Each time in the In and Out columns opens Edit for that punch (Starter and up) | Click the time. A break or a label switch inside a shift is edited from **Every punch** |
| "The home page changed" / "Where is the part about the fixed terminal and GPS?" | The home page was shortened on 2026-11-28: a Tablet / Phone switch at the top, pricing higher up, six features with a "Show all features" button. The section that said a fixed terminal beats GPS was removed, because the product does both | Nothing to do. Both ways to clock in are offered: the customer's own tablet at the door, or each person's own phone |
| "Is there an app?" | Both apps are in the App Store and Google Play since 2026-12-15, with every paid plan | Use the "Phone apps" answer under "How punching works" below |
| Activity Map: "No punches with a location in this filter" | The message now reads "Punches made from a phone save one. Tablet punches do not." (the old text wrongly said tablets with a geofence save one) | Expected: a tablet at the door saves no position |

Also on 2026-11-28: a message-centre post (the bell) tells every admin that **Scheduling is now included in Growth and
Business**; Starter keeps the $14.95 add-on and its 14-day trial. A Starter customer with the add-on who asks "should I
move to Growth?": Growth is $39.49 against $34.44 for Starter plus the add-on, and adds lunch breaks, visitor check-in and
room for 6 sites and 60 employees; the add-on then ends by itself at the end of the month already paid.

Later on 2026-11-28 (manager accounts):

| What the customer says | What changed | What to do |
|---|---|---|
| A manager: "Settings and Admins disappeared from my menu" | Those two menu items were shown to managers by mistake and led nowhere (a manager could never open Settings or the Admins list). They are now hidden for managers | Nothing is lost. Settings and the Admins list are for the owner and co-admins. If the manager needs them, the owner can make them a co-admin |
| An owner: "My manager's app or page shows an error since today" / a manager sees a blank team or plan | Managers now receive only the names and plan of the owner and other admins (no email, sign-in dates or account details), and see no pending invitations or join requests | Flag POSSIBLE REGRESSION with the manager's account and the page or app screen. Their own profile, employees, punches, schedules and requests are unchanged |

## What changed on 2026-11-17 and 2026-11-18 (read first: new releases, symptoms and what to do)

Many changes shipped in two days while customers were using the product. Nothing here is known to be broken, but a ticket
that matches one of the symptoms below is probably about one of these changes. **If a ticket could be caused by one of
them, put "POSSIBLE REGRESSION: <the change>" as the first line of that ticket's entry in the digest and quote what the
customer saw**, so the owner can look the same day. A customer or employee who cannot clock in or out is CRITICAL as always: follow
the CRITICAL steps first. Never edit punch rows to fix these (see the ground rules); draft the reply and put the exact row in
the summary.

| What the customer says | What changed / most likely cause | What to do |
|---|---|---|
| "Where is Company Info?" / "I cannot find overtime, rounding, alerts, the logo" (from 2026-11-20) | The long Company Info window became a **Settings** page, same fields saved the same way: left menu Settings (also in the profile menu and the phone menu) with four tabs: **Company** (name, address, phone, industry, logo), **Pay and hours** (week start, pay frequency, rounding, overtime, evening hours), **Clocking** (remote and phone clock-in, work labels, lunch breaks, visitor check-in), **Managers and alerts** (managers see all sites, alerts). A company picker shows at the top when the account has several companies. Managers do not have it, as before | Point them to the tab. Changes are saved with the **Save changes** bar at the bottom; leaving with unsaved edits asks first. The New company window is unchanged. If a value "did not save": ask whether they pressed Save changes and whether an error showed above the form; a Free account past its preview still sees overtime, evening hours and remote clock-in locked, as before |
| "Where is Phone clock-in?" / "I do not see the Phone column" | Since 2026-11-17 phone clock-in is hidden until it is in use (company Remote Access switch on, someone granted it, or the owner chose phones/both in the first-run question) | Not on for them yet. Path: Settings (left menu or profile menu), Clocking tab, Remote Access, "Set up phone clock-in". See "Phone clock-in: the quick way" |
| "Why do I have Phone clock-in? Can my employees punch from their phones? I do not want that" | Same change: the owner no longer sees it unless it is in use | No: nothing lets anyone punch from a phone unless the owner switches it on AND grants it person by person. Reassure, no action needed |
| Manager: "Phone clock-in is not turned on for your company yet. Ask the account owner to turn it on." | Only owners and co-admins turn the company switch on; managers can invite and grant at their own sites once it is on | Expected message, not a bug. The owner turns it on |
| Several companies on one account: an employee shows "Portal only" although phone clock-in is on | Each person is judged by their own company's switch; the window manages one company and names it at the top | Open Phone clock-in for that company (Settings, pick that company at the top, Clocking tab, "Set up phone clock-in") |
| Invitation arrived in the wrong language | The admin picks the language when sending (Email language: English / Francais, default = the admin's screen language, remembered in that browser). The set-password page has its own EN/FR switch | Resend the invitation with the right language. An employee who already activated must be revoked first (Edit employee, Revoke Access), then invited again |
| "Invited" but no email arrived | The invitation row is now removed/restored when the email fails to send, so this should not appear any more. Spam folders and the hourly email limit are the usual causes | Check the spam folder, then the employee's email address; if the screen says "too many emails", wait an hour |
| Portal on a phone: "Could not record punch", still shows Clocked in, then "You are not clocked in yet" (before 2026-11-18 evening) | A weak connection lost the server's reply, the punch WAS stored (found 2026-11-18). Fixed in cache v101: the portal retries safely and re-checks | Tell the employee to reload the portal: the punch is almost always there. Check Activity first; add a missed punch only if it is really absent |
| Portal on a phone after the fix: "No connection. Your punch was NOT recorded" | Nothing reached the server | Retry when the signal is back; if it persists, take the exact time and report it |
| Tablet: "Error saving punch: Failed to fetch" | Weak Wi-Fi; before cache v103 the punch could be stored with the reply lost | Check Activity: if the punch is there do not add another one. Tap again only if it is absent |
| Activity "Map" button / colours on the punch map (new 2026-11-18) | Map shows located punches in the current filter, green inside the geofence, orange outside, grey no position; filled dot = IN, ring = OUT; the pin on a row opens one punch with its GPS accuracy and distance | A punch without a dot had no position: a fixed kiosk tablet does not save one, and a phone that refused location has none. It is not an error |
| "Blocked / outside the geofence while standing at the door" | Phones are often 10 to 30 m off indoors; a 25 m radius in Strict mode turns people away (the editor now advises 50 to 100 m and warns under 50 m in Strict) | Edit the site, Set Geofence, raise the radius to 50 to 100 m; offer Lenient if they only want a warning |
| Homepage: "the login button disappeared" (phone or half-width window) | The links moved into the menu button (three lines) at the top right | Open that menu: Admin Login and Employee Portal are inside |
| A table is cut off or scrolls sideways at a mid-width window; employee portal header looks different on a phone | Layout fixes of 2026-11-17: tables scroll sideways, the portal header shrinks | Expected; ask for a screenshot and the window width if something is really unreachable |
| Something looks like the old version | Tablets and installed pages update only when the service worker version changes (current: v103 on 2026-11-18); a page left open can be a day behind | Reload (hard refresh) or close and reopen the app; on a kiosk tablet reload the page once |

**Not yet seen with real customers** (so a ticket here is more likely to be a real bug, flag it): an invitation email that
fails to send, a French invitation email, an account with several companies using phone clock-in, a manager signed in to the
phone clock-in screens, and a tablet on very bad Wi-Fi. Also new and used by nobody yet: the Activity crew map on busy
accounts (it draws at most the latest 300 located punches).

Quick checks the owner's tools can do for a suspected regression: the punch list for that employee (is the punch there?),
two punches of the same type in a row, and the audit log events plan_write_blocked, role_write_blocked, cross_tenant_write_blocked.
As of 2026-11-18 evening none of these showed anything unusual after the releases, and no same-type-in-a-row punches existed in
the previous 48 hours.

## How punching works (the usual source of confusion)

- The kiosk is a shared tablet, phone or PC set up per site (Sites, Kiosk Shortcut). Staff tap their
  name and enter their PIN. No login.
- The employee portal (employee.html) shows schedule, hours and time off. It can also clock in and
  out remotely, but only when BOTH are on: the company's "Remote Access" switch and that employee's
  own "Remote Clock-In" grant (Employees, edit). "Can't find a punch button" is usually no kiosk set
  up, or one of those two switches being off.
- Phone apps (in the stores since 2026-12-15). YES, there are two, for iPhone and Android: **PunchClock Crew** for
  employees (clock in and out, hours, schedule, time off) and **PunchClock Crew Admin** for owners and managers (who
  is in, requests, schedule, hours, the employee list, tablet mode). Links that open the right store on any phone: www.punchclock.ca/app (employees)
  and www.punchclock.ca/app/admin (admins). Signed-in admins also find QR codes, a message to copy and a poster under
  the account menu, Get the apps.
  **Where things are in the Admin app** (checked against punchclock-admin-app main a71fec5, 2026-12-16; screen names
  as shown, English / French):
  - Bottom tabs: **Today / Aujourd'hui**, **Requests / Demandes**, **Schedule / Horaire**, **Activity / Activité**,
    **More / Plus**. There is NO "Employees" tab in the bar: the employee list is one tap further, inside More / Plus.
  - **Employees: More / Plus > Tools / Outils > Team / Équipe** ("Employees, PINs and portal access" / "Employés, NIP
    et accès au portail"). Tap a person to open their sheet: **Name / Nom**, **Employee code**, **Email**, **Site**,
    **Remote clock-in**, then **Save / Enregistrer**. The same sheet has **Set a new PIN / Définir un nouveau NIP**,
    **Invite to the employee app / Inviter à l'application employé**, **Revoke access**, **Deactivate / Désactiver**.
    **Add employee / Ajouter un employé** is the person-plus button at the top of Team. This is the app's equivalent of
    the website's Employees tab and Edit employee: answer "it is in the app" for all of these.
  - Managers (Gestionnaire) have Team too, but see and edit only employees at their own sites; someone with no site or
    at another site is not in their list (the owner or a co-admin edits them). Managers cannot delete employees or set
    fixed paid time (website only, owner or co-admin).
  - More / Plus also has **Hours report / Rapport d'heures**, **Use this device as a kiosk / Utiliser cet appareil comme
    borne**, and, for owners and co-admins only, **Company and site settings / Paramètres de l'entreprise et des
    sites** (hidden for managers).
  - NOT in the app: the company's name, address, phone and logo. Those are on the website only: **Settings / Paramètres
    > Company / Compagnie**, then **Save changes / Enregistrer les modifications**; owners and co-admins only. Fixed
    paid time per shift is also website only.
  - **Kiosk mode in the Admin app** ("Who is clocking in? / Qui pointe ?", a lock "Admin" at the bottom): the big text
    at the top is the **company name** and the line under it is the **site name**, never a person. "The tablet shows a
    strange word or something like a password at the top" = the company name was typed that way (often at sign-up):
    the owner or a co-admin renames the company on the website (Settings > Company); a wrong second line is the site
    (Sites, or the app's Company and site settings). The kiosk picks up the new name when it is reopened, or within
    30 minutes. Do NOT send them to Edit employee for this. If they say it IS their password: it was typed (or
    autofilled) into Company Name at sign-up, the field right after Password. Besides the rename, suggest an owner or
    manager change their ADMIN password: punchclock.ca, Admin Login / Connexion Admin, Forgot password? / Mot de passe
    oublié? (6-digit code by email). The employee portal reset (employee.html) is for employees, not for this.
  Plans (owner's decision, 2026-12-15, replaces "Growth and Business only"): both apps come with every PAID plan,
  Starter and up. Never Free, and not during the 14-day Free preview either (the browser employee portal does open
  during the preview). The admin app's Apple Watch app and punch notifications are Growth and up; the employee Apple
  Watch app comes with the employee app. Apple Watch and arrival reminders are iPhone only.
  "It says the plan does not include the app": the account is on Free. They can keep using punchclock.ca in the
  browser, or the owner can move to Starter. If the account is on a paid plan, flag it POSSIBLE REGRESSION.
  Employees sign in with the email and password of their employee portal; no access yet means the admin invites them.
  A punch made from the employee portal on a phone is tagged MOBILE in Activity. Portal punches use the employee's
  assigned site, and geofence distance is measured against it. Someone set up to work at more than one site gets a site
  choice in the clock-in bar (see "One employee at two sites").
- Sales: a prospect who asks about "the terminal" (how to get it, who supplies it) may not want a fixed
  device at all: staff placed at client sites, crews on the road. Do not answer with kiosk steps only.
  Give both ways in the same reply, then ask how their people work. (1) Employees punch on their own
  phones through the employee portal: nothing to buy or install, each punch carries its time and GPS pin,
  Starter and up (a new Free account can try it during its 14-day preview). (2) A shared kiosk at a fixed
  place: any tablet or spare phone they already own, included in every plan; we sell no hardware. Both can
  be used in one account. (Recruiting-agency prospect, 2026-11-16: three kiosk-only replies in a row missed
  what they were really asking.)

## "How do I turn X on or off?" (since 2026-12-15)

- One place lists everything: **Help** (the ? at the top), article **Turn features on or off**. It shows each feature, whether it is
  on right now, the plan it needs, and a **Show me** button that opens the right screen and rings the switch. Same list from
  **Settings**, link "See everything you can turn on or off". Each switch in Settings also has a "How it works" link.
- Only owners and co-admins can change them; a manager sees the list without the buttons. "Show me" changes nothing by itself:
  they flip the switch and press Save.
- Where each one lives: Settings > Pay and hours (overtime, evening hours, punch rounding); Settings > Clocking (phone clock-in,
  arrival and departure reminders, work labels, lunch breaks, visitor check-in); Settings > Managers and alerts (managers
  schedule all sites, employee availability, alert emails); Sites > Edit > Set Geofence; Employees > Edit > Fixed paid time.
- Videos to send (EN https://www.punchclock.ca/en/guide/, FR https://www.punchclock.ca/fr/guide/), add #id for one:
  turn-features-on-or-off, employee-availability, set-up-geofencing, set-up-phone-clock-in, track-lunch-breaks,
  visitor-check-in, work-labels-at-clock-in, manager-alerts.
- Tablet approval (since 2026-12-20, all plans): Sites, Kiosk Shortcut lists each tablet with a code ("Tablet A1B2C3") that
  also shows at the bottom of that tablet's punch screen. Owners and co-admins (not managers) can Remove a tablet (blocked as
  soon as it reloads), Allow it again, and turn on "Only approved tablets can clock people in", after which a new tablet shows
  "waiting for approval" until they click Approve next to its code. Nothing is pre-ticked when the switch goes on.
- "Our tablet says it was removed / is waiting for approval": the owner opens Sites, Kiosk Shortcut, finds the code shown on
  the tablet, and clicks Allow again (removed) or Approve (waiting). A tablet listed with "Reload this tablet once before
  approving it" must be reloaded first. The waiting screen checks again every 5 minutes on its own.
- With the switch off, Remove blocks the tablet, but clearing the tablet's browser data makes it a new tablet that works
  again. For a hard guarantee, turn the switch on. Phone punching (employee portal) is not covered by tablet approval.

## Employee availability is a switch, off by default (since 2026-12-15)

- Employees used to be able to mark days they cannot work in the portal and the app, without approval. Now they see
  the Availability section only if the company turned on "Employees can set their availability" (Settings, Managers
  and alerts; in the admin app: Settings). Off by default, on every plan. Owners and co-admins can change it.
- "My employees lost the Availability tab" / "I can't set my availability": the switch is off. An owner or co-admin
  turns it on; the employee opens the page again (the app: opens the Schedule tab again).
- "My full-time staff block their own days": leave it off. They use Time Off, which a manager approves or denies.
- Nothing was deleted. Days marked earlier still show on the schedule, and a manager adds or removes them in the
  employee's profile (Employees, edit, Availability) whether the switch is on or off.
- An app version that has not updated yet may still show the section while the switch is off. Changes there are
  refused with an error; closing and reopening the app picks up the update.

## Wrong hours on a phone punch (clinic customer, 2026-10-14)

- Symptom: a day shows about 23 hours instead of about 1 hour.
- Cause: the portal page did not finish sending the clock-out until it was reopened the next morning
  (22 hours later); the portal has no offline queue, so the likely reason is the phone suspending the
  page in the background right after the tap. The portal sends the tap time along with the punch,
  but the server only trusted that time within a limited window, so it stamped the sync time while
  keeping the real date and time for display. Hours use the stamped time. The GPS pin on such a punch
  is likely from when the page woke up, not from the tap (the late OUT and the next IN had identical
  coordinates). This was first described as an offline app queue; that was an inference, not a fact.
  Since 2026-10-19 the portal drops a GPS fix taken more than 30 seconds after the tap, so a delayed
  punch carries no location instead of a wrong one. Older delayed punches may still show a wrong pin.
- Fixed 2026-10-15: the phone's time is now trusted for 48 hours. Activity shows a grey LATE SYNC tag
  on phone punches synced late, and a red CHECK TIME tag if the stamped and displayed times differ by
  12 hours or more.
- Past 48 hours late, the stamped time is still the sync time. Fix: Activity, Edit on the punch,
  re-save the date and time. Employees should open the app once they are back online.
- Diagnosis query: compare punches.punched_at with punch_date + punch_time (company time zone), and
  check synced_late and source.

## Employee can't sign in to the portal (clinic customer, 2026-10-19)

- Symptom: "invalid credentials or account not verified" although the employee is sure the password is
  right, and "Forgot password" seems to send nothing.
- Cause found: portal login compared the stored email with the lowercased typed one, so an account
  stored with a capital letter in the email could never match. Fixed 2026-10-19: stored emails are
  lowercased, a trigger keeps them lowercase, and both login functions ignore case. A password
  reset would NOT have fixed this, because login failed the same way afterwards.
- Forgot password only sends a code to the exact email the account is registered under, and says
  nothing either way (so addresses cannot be probed). If no code arrives, ask which address the
  employee typed and compare with employee_portal.email.
- Diagnosis: check employee_portal (status = active, password set, last_login), then Resend's sent
  list for that address. A reset sends an email titled "NNNNNN - Your PunchClock Crew verification
  code". If none exists there, no code was generated for that address.
- Admin workaround when someone is locked out: Admin, Employees, resend the portal invitation.

## Google and Apple sign-in for admins (since 2026-11-29)

- Who: owners, co-admins and managers, on the website's sign-in and sign-up pages ("Continue with Google",
  "Continue with Apple"). Employees are not concerned: the portal keeps email and password, the tablet keeps the PIN.
- New account: Google or Apple confirms the address, the form then asks only for the name and the company name.
  No password is chosen and no verification code is mailed. To get a password later: "Forgot password".
- Existing account, same address: Google (Gmail or a Google Workspace address) or Apple (the real address, not
  "Hide My Email") opens that same account and the password keeps working. The account holder gets an email saying
  that Google or Apple was connected.
- "An account already uses this email address": the provider does not vouch for that address (a non-Google mailbox
  signed up at Google, Apple's hidden address), or the person is an invited co-admin or manager who has not accepted
  the invitation yet. Answer: sign in with the password once (or accept the invitation first), then
  My Profile, Connected accounts, Connect.
- Connecting or disconnecting (My Profile, Connected accounts) first asks for the password, or for an account that
  is already connected. That is on purpose: a session alone must not be able to change how the account is opened.
- The buttons do not appear on a device set up as a clock-in tablet (a Google or Apple session left open on a shared
  tablet would let the next person in), in the demo, or in the phone apps yet (planned).
- "The Google window does not open" or "the button is missing": a pop-up or tracker blocker. Allow pop-ups for
  punchclock.ca, or use email and password; nothing is lost.
- We receive only the name, the address and an account identifier. Never the Google or Apple password, never
  contacts, mail or files. It is written in the privacy policy (sections 1, 6 and 9).
- Two-step sign-in: see the next section.

## Two-step sign-in for admins (since 2026-11-30)

- What it is: after the password (or Google, or Apple) the person must give a second proof: a 6-digit code from an
  authenticator app, a passkey (Windows Hello, Touch ID, Face ID, fingerprint, security key) or one of ten recovery
  codes (each works once). Admins only. Employees (portal) and the clock-in tablet (PIN) are not concerned.
- Plan: Starter and up (same rule as geofencing). Free sees it locked in My Profile with "See plans". An account that
  already has it keeps it if it later drops to Free.
- Where: My Profile, "Two-step sign-in": set up the authenticator (QR code, or type the key), add or remove passkeys,
  make new recovery codes. Every change first asks to confirm it is you (the password, a connected Google or Apple
  account, or, once the account has a second step, the second step itself). Recovery codes are shown once: if they
  are lost, My Profile, "New codes" makes ten new ones (the old ones stop working).
- The owner: Admins page, card "Two-step sign-in for your team": a switch "Require two-step sign-in for all admins"
  (the owner needs their own second step first), who has it on, and "Reset" for someone who lost their phone. Turning
  the switch on signs out every co-admin and manager who has no second step and disconnects their AI apps (Claude,
  ChatGPT); they set it up at their next sign-in (a password sign-in first asks for a code mailed to the account
  address). Co-admins and managers cannot change this.
- A person's FIRST second step (authenticator or passkey, in My Profile or at a required set-up) ends their other signed-in
  devices and also disconnects their OWN AI apps (Claude, ChatGPT), because a connection made on a stolen password would
  otherwise outlive the new protection. Only that person's connections; the recovery-codes screen and the "set up" email
  both say so. If someone says "my Claude/ChatGPT stopped working" after turning two-step on, this is why: they connect
  again from AI apps in the menu. Adding a second method later (or replacing one) cuts nothing.
- Lost phone: sign in with a recovery code, then set up a new authenticator. No recovery codes left: the owner uses
  "Reset" on the Admins page (the person is signed out everywhere and emailed). **An owner who lost both the phone
  and every recovery code has no way back by themselves**: do not reset on an email request alone; send it to
  the product owner, who checks who it is.
- Five wrong codes stop that sign-in; codes are also paused after 5 wrong in 15 minutes or 20 in a day. The person is
  told to wait, use a passkey or a recovery code, or sign in again. The owner is emailed when this happens.
- Emails the person gets: two-step set up, a method removed, a recovery code used, locked, reset by the owner.
- The AI apps page (connect.html) asks for the second step too. An account that must still set it up is sent to
  punchclock.ca first.
- The Admin phone app (PunchClock Crew Admin) asks for the second step after the password: an authenticator code,
  or a recovery code. Setting two-step up, and passkeys, work only on punchclock.ca; a passkey-only account is told to
  add an authenticator app there. An account that must still set it up is sent to the website. Leaving kiosk mode
  on a tablet asks for the second step too.
- Old pages open in a browser tab (cached) show "wrong email or password" for such an account: reload the page.
- Where it is written for customers: FAQ "What is two-step sign-in?", the help centre (Security), the pricing card
  (Starter), the privacy policy (sections 1 and 3).

## Phone clock-in: the quick way (since 2026-11-17)

- **It stays out of sight until it is in use (2026-11-17, owner's request).** The Team menu entry (and the phone menu entry),
  the Phone column on Employees and the bulk "Invite to phone clock-in" button only appear once the company's Remote Access
  switch is on, someone has been granted remote clock-in, or the owner chose "their own phones" or "both" in the first-run
  question. Everyone else never sees the word "phone" in the admin screens, so nobody wonders whether their employees can
  suddenly punch from phones: they cannot unless the owner switches it on and grants it person by person. The way in is
  **Settings** (left menu or profile menu), the **Clocking** tab, **Remote Access**, **Set up phone clock-in** (owners and
  co-admins; managers do not see it). If a customer says "I do not see Phone clock-in": it is not on for them yet, send them that path.
- **Where (once it is on):** left menu, Team, **Phone clock-in**. One window: tick who may
  clock in from their phone, type any missing email, choose where they can clock in for each site, press **Send N
  invitations**. It turns on the company's Remote Access switch if it is off, writes the email if one was typed, sends
  the portal invitation, and grants the employee's Remote Clock-In, in that order. A confirmation explains the grant first.
- **Where can they clock in** (per site, only for a site with no address): "Anywhere" (location saved when the phone allows
  it) or "Anywhere, location required" (Strict, no address: the roaming-crew setup). A site that has a geofence shows its
  radius and a Change button that opens the site's own geofence settings.
- **The Phone column** on Employees replaced the old "Email report" column. It reads: Needs an email (Add email), Not
  invited (Invite), Invited (Resend), Portal only (Allow clock-in) or Can clock in. Free accounts past their preview see
  "Starter and up". The bulk bar has **Invite to phone clock-in**. Whether an employee gets the automatic email report is
  still set in their Edit window.
- **A manager** can invite people and grant phone clock-in at their own sites once the company's Remote Access switch is on.
  Turning that switch on is the owner's: if a manager presses Invite or Allow clock-in while it is off, the screen says
  "Phone clock-in is not turned on for your company yet. Ask the account owner to turn it on." (nothing is written). Managers
  do not see the Phone clock-in menu entry or window.
- **Several companies on one account:** the Employees list shows everyone together, and each person is judged by THEIR
  company's Remote Access switch (an employee of a company where it is off reads "Portal only" even if another company
  has it on). The bulk invite turns the switch on for each company among the people chosen. The Phone clock-in window
  manages one company, and names it at the top when the account has more than one; "Set up phone clock-in" in Settings
  opens it for the company being edited.
- **"Could not record punch" on a phone, then "You are not clocked in yet" (fixed 2026-11-18):** on a weak connection the server could
  store the punch while its reply never reached the phone, so the portal showed an error and stayed on the old state. The
  portal now sends one id per tap and retries up to three times with the same id (the server answers the first result, never
  a second punch), gives up a silent request after 20 s, and always re-reads the punches afterwards so the screen matches the
  server. If the punch did go through it says "Clocked in/out"; if not it says "No connection. Your punch was NOT recorded".
  Before that fix: ask the employee to reload the portal (the punch is usually already recorded) and check Activity; add a
  missed punch only if it is really absent.
- **Forgot to clock in or out (since 2026-11-24):** the employee reports the real time themselves: in the phone app (Home shows
  "Still clocked in?" after 12 hours, or Hours > Report a missed punch) or in the employee portal (My Hours > Report a missed
  punch). Up to 14 days back. The forgot-to-clock-out alert now also emails the employee (when they have a portal login) and
  pushes to their phone, both leading to that form. The manager approves it under Requests. If a manager already added a punch
  by hand for that shift, approving shows both times and asks which one is right (the other is removed, or the request is
  declined). Older than 14 days: the manager adds it from Activity.
- **Tablet shows "Error saving punch: Failed to fetch" (weak Wi-Fi), 2026-11-18:** the punch may be stored with only its reply lost.
  The terminal now re-reads the server before reporting a failure and shows the normal green confirmation if the punch is there;
  it never re-sends a punch by itself. If a red error stays, nothing reached the server: tap again once the Wi-Fi is back. Before
  this fix an employee who tapped again got "Already clocked in": the first punch was real, do not add a second one.
- **Language of the invitation email (2026-11-18):** the admin picks it when sending: an "Email language" choice (English / Français)
  beside the invitation button in the Edit employee window and above the Send button in the Phone clock-in window; the
  confirmation names the language. It defaults to the admin's screen language and is remembered in that browser. There is
  no per-employee language stored yet (that would need a database column). The set-password page the employee reaches from
  the email has its own EN/FR switch; the portal otherwise starts in the phone's/browser's language. If a French-speaking
  employee got an English email, resend the invitation with Français selected.
- **First-run question:** a new account with no punches is asked on the dashboard "How will your team clock in?" (tablet,
  their own phones, both). The checklist then lists the matching steps; for phones the last step is the first punch from a
  phone (a punch whose source is mobile). The answer is kept on that browser only; "Change how your team clocks in" on the
  checklist asks again.
- It writes only settings that already existed, so every old way (Settings, the employee's Edit window, the bulk
  buttons) still works and agrees with it.
- **"N could not be sent" or "Stopped: the hourly limit on emails was reached"** (since 2026-11-17): an account can send
  30 invitations and other one-off emails per hour (schedule emails have their own, higher limit). At the limit the window
  stops, says why, and leaves the people it did not reach ticked; the bulk button says how many went out before it stopped.
  Answer: wait an hour and press Send again, nothing is lost. The one person whose invitation was refused at the limit can
  show **Invited** although no email arrived: press **Resend** in the Phone clock-in column. In the window, any other reason shown
  after the count (for example a bad email address) concerns that person only and the others were still sent; the bulk
  button on the Employees list stops at the first failure of any kind and says how many went out before it.
- **Checked on the live site on 2026-11-17** with a real owner account and a test employee: the Phone column and the window
  show the right state for every person, and an employee who "Can clock in" sees the Clock In button at the top of the
  portal, is asked "What are you working on?" when work labels are on, and the punch appears in Activity with a Mobile tag.
  When the phone or browser gives no location and the site is not Strict, the punch still goes through and is tagged
  "No location". The invitation email itself and the map pin were not part of that check.
- **Display problem at mid widths (found and fixed 2026-11-17):** in a window wider than a phone but narrower than about
  1,250 px (a small laptop, a tablet held sideways, a half-width browser window) the right-hand columns of the Employees
  list (Phone, Status, Actions with Edit) used to be cut off. Tables now scroll sideways at those widths, so every column
  can be reached; Reports had the same problem at about 800 px and is fixed too. A customer on a copy opened before the
  fix may need to reload the page (or fully close and reopen the app on a tablet). If someone still says they "cannot find
  the Edit button" or "the Phone column is empty", ask about the window size, tell them to scroll the table sideways, and
  check they are on the current version.

## GPS and geofencing (sales questions come up often)

- Phone punches (employee portal, "Remote clock-in") record GPS latitude/longitude, accuracy and, when the
  employee's site has a location, the distance from it. Admins see a map pin per punch in Activity.
- Remote clock-in needs BOTH the company's Remote Access switch and a per-employee Remote Clock-In
  grant (set individually or in bulk from Employees). Employees activate the portal from an email
  invitation. Nothing to install: it runs in the phone's browser and can be saved to the home screen.
  By default an employee who refuses location access can still clock in (the punch has no pin and is
  flagged "no location" when the site has an address). To make location mandatory, use Strict mode.
- Maps (2026-11-18): Activity has a **Map** button next to Filter that shows every punch with a location in the current filter
  on one map (latest 300), with the site circles; dot colour = status (green inside, orange outside, grey no position), filled
  dot = IN, ring = OUT; tap a dot for name, time, status and distance. The pin on a row opens that single punch with a light
  circle for the GPS accuracy, a dashed line to the site with the distance, and an IN/OUT + time label. The radius editor now
  advises 50 to 100 m (phones are often 10 to 30 m off indoors) and warns under 50 m in Strict mode; site cards show radius and
  mode, e.g. "75 m · Strict". A punch with no dot on the map had no position (grey status), a fixed kiosk tablet does not save one.
- Geofence: each site can have a location and a radius of 25 to 500 m, in Lenient mode (the punch goes
  through with a warning if GPS is unavailable) or Strict mode (blocked outside the radius or without
  GPS). The kiosk blocks a punch outside the radius. Portal punches only block in Strict mode.
- Crews that move between job sites (location required, clock in from anywhere): edit the site, open
  Set Geofence, choose Strict and do NOT set an address (or press Remove Geofence first, then choose
  Strict). Every phone punch then needs a location, with no distance limit, and each punch carries its
  GPS pin. Do not combine Strict with an address for a roaming crew: a portal punch counts against the
  employee's assigned site, so they would be blocked anywhere else. The kiosk is not affected by Strict
  when the site has no address.
- Refused for being outside a Strict site, then "Send my real time" (built 2026-12-11): when a live phone or portal
  punch is refused as too far, the server writes the refusal down (distance, GPS accuracy, site radius; no coordinates;
  kept 7 days, deleted with the account). The distance is what the phone reported, not proof.
  The phone app and the portal offer "Send my real time": the employee enters the time they really left or arrived and a
  reason (required). It becomes a normal missed-punch request, sent within 15 minutes of the refusal, with that evidence
  attached; the manager approves or denies it under Missed Punch Requests in Activity (admin app: Requests), where the
  request reads "Sent after a refused clock-out at 17:42: 37.8 km from the site (radius 150 m, GPS ±25 m)". An approved
  punch shows the AFTER REFUSAL badge in Activity. Limits: a clock-out at most 16 h back and not before the open clock-in; a
  clock-in at most 2 h before the refusal and after the last clock-out; one pending request per shift; the usual 5 pending
  and 10 a day. Not offered when location is off (location is the only evidence), on Lenient sites (nothing is refused),
  on the kiosk (it has its own PIN missed-punch report), or from the watch (it says to send it from the iPhone). Error
  "only within 15 minutes of a refused punch": use the plain Report a missed punch form instead.
- Plans: Free (1 site, 10 employees), Starter $19.49/month CAD (2 sites, 25 employees), Growth $39.49
  (6 sites, 60 employees), Business $79.49 (unlimited). Flat price per account, not per employee. Remote
  clock-in and geofencing are Starter-and-up features (Free previews them 14 days; see the plan table below).

## Kiosk link or QR "opens the sign-up page" (retail customer, 2026-11-04)

- What the page does: a kiosk link is the site address plus `?kiosk=<site id>`. A device also remembers its kiosk
  in its own browser storage (`pc_kiosk_device`), so a home-screen icon that opens the bare address returns to the
  punch page only while that storage survives. With no `?kiosk=` and nothing stored, the page shows the landing
  (sign-up) page. If the site id is unknown the landing page shows with a red "Kiosk URL not found" message. Any
  error in the lookup also falls back to the landing page silently.
- Check in this order: (1) is the kiosk really down? Compare the latest punches of that site by `source` (`kiosk`
  versus `admin`) and the site's `kiosk_devices.last_seen`; a tablet that never reached the page leaves no check-in.
  (2) Does the link work from a fresh browser? POST `{action:'kiosk_bootstrap',kioskV:2,kioskSiteId}` to secure-db
  and expect `ok:true` with the site and employees, then open the link in a clean mobile browser with the
  `kiosk_device_checkin` call stubbed so no fake terminal is added to the customer's list. (3) Is the QR valid?
  Run the page's own encoder on the link and decode it with a second scanner (zbar). All three were fine on
  2026-11-04, so the cause was on the tablet or in how the code was opened.
- Reply with a QR-free path: Sites, the site's kiosk shortcut, "Copy link", send the link to the tablet and open it
  there, then "Add to Home Screen". Ask for the address shown in the tablet's browser, the tablet model and browser,
  and any red message. A reset needs a confirmation tap, so an accidental reset is unlikely.

## Everyone was signed out on 2026-10-19 (evening, Toronto)

- All admin sessions were reset once as a security precaution. If a customer says they were suddenly
  logged out of the admin dashboard around that date, that is expected: sign in again with the usual
  email and password. Kiosks, clock-in and the employee portal were not affected.
- Keep the explanation to: a security update required everyone to sign in again.

## What each plan includes, and the 14-day preview (from 2026-10-24)

The pricing page, the in-app locks and the server jobs all follow this table. If it changes, change all three
(`index.html` `featureEntitled`, `public.has_paid_features`, the pricing cards and FAQ) in the same commit.

| | Free | Starter $19.49 | Growth $39.49 | Business $79.49 |
|---|---|---|---|---|
| Company / sites / employees / admins | 1 / 1 (2 during the 14-day preview) / 10 / 1 | 1 / 2 / 25 / 2 | 1 / 6 / 60 / 4 | 1 / unlimited / unlimited / 6 |
| PIN clock-in on the customer's own tablet or computer (we supply no device), dashboard and activity log, PDF reports, missed clock-out alerts | yes | yes | yes | yes |
| Geofencing, remote clock-in, employee portal, time off, Excel and CSV export, add / edit / delete punches, overtime tracking, evening hours, automatic email reports (employees and the accountant's payroll summary), two-step sign-in for admins (authenticator app or passkey; locked on Free, no preview; an account that already has it keeps it after a downgrade) | no | yes | yes | yes |
| Lunch breaks, visitor check-in, fixed paid time per shift | no | no | yes | yes |
| Employees who work at more than one site ("Also works at") | first 14 days only | first 14 days only | yes | yes |
| Scheduling (shifts, holidays and the Québec holiday button, work labels, calendar sync for employees) | 14-day trial only | $14.95 add-on, 14-day trial | included | included |

- **Growth and Business include Scheduling (from 2026-11-26).** Starter buys it as the $14.95 add-on and can try it
  free for 14 days. The rule lives in four places that must agree: `index.html` `hasSchedulingAddon`, secure-db
  `schedulingActive`, the database helper `admin_scheduling_active` (portal schedule, portal labels and clock-in
  label, calendar link) and `stripe-handler` (refuses the add-on checkout for Growth and up).
- A Starter customer who pays the add-on and moves to Growth or Business: the add-on subscription is set to end
  with the month already paid (no refund, per the Terms; no further charge). Scheduling stays on the whole time,
  because the new plan includes it. Nothing for the customer to do. If they later move back to Starter, they buy
  the add-on again (or start the trial, if they never used it).

- Every Free account previews the Starter features until **14 days after it was created, and in any case until
  2026-11-06**. The lock starts at midnight Eastern at the start of 6 November (the screens and the portal lock at once;
  the clean-up job below runs 10 minutes past every hour, so settings are switched off by 00:10). Accounts created after
  23 October keep their full 14 days and lock later. After that the controls lock, the hourly job
  (`enforce_plan_features`) switches off overtime and evening hours, and the email reports stop (recipients stay on file
  and resume the day they upgrade).
  Geofences and the remote clock-in switch are switched off by the same job but their
  settings are kept aside (`sites.geo_*_bak`, `companies.remote_punch_bak`) and come back automatically within the hour
  of an upgrade. The employee portal stops at once for a company that is not entitled (its employees see "your
  employer's plan does not include the portal"), which also stops remote punches and their time-off requests; the
  Time Off page and the portal invitation / remote grant controls are replaced by an upgrade note. Nothing is deleted.
  Lunch breaks and visitor check-in have no preview.
- If a Free customer complains that a feature disappeared: it is as advertised on the pricing page, they had a
  preview period to try it, and upgrading brings everything back as it was (recipients, geofences, the remote switch
  and time-off entries are still saved; overtime and evening hours need to be switched on again).
- A small number of grandfathered accounts have unlimited limits (the owner's own company and one partner account). Never grant or promise this to a customer.
- **One company per account, on every plan** (owner decision 2026-12-01; only the comped `unlimited` accounts are not capped). Sites are counted
  inside that company (2 Starter, 6 Growth, unlimited Business). ALL active employees of the account count together toward the plan's
  limit (Free 10, Starter 25, Growth 60, Business unlimited): past it, extra seats are $4.90 each per month (Starter and Growth) or the
  customer moves to Business. A customer who runs a second business opens a separate account with another email address (accounts
  cannot be merged). Counts are enforced in the app and in secure-db ("your plan allows 1 company"); the pricing page, FAQ "Can I have
  multiple companies under one account?" and this table say the same. Before 2026-12-01 Growth advertised 3 companies and Business unlimited;
  no account ever used more than one.
- **Refunds: none (owner decision, 2026-11-12; Terms of Service section 4).** Every payment is final, including the
  first one and a plan cancelled an hour after paying: customers had the free 14-day preview to evaluate. Answer a
  refund request politely: no refund, as stated in the Terms; cancelling stops any further charge; they keep the paid
  plan until the end of the period already paid; the account then returns to the Free plan with nothing deleted.
  Never promise, hint at or process a refund or credit, and never say "exceptionally". If the customer insists,
  disputes the charge or mentions a chargeback, escalate to the owner and send only a holding reply.

## "I paid but it still says Free" (new customer, 2026-11-23)

Symptom: the customer paid (they have the Stripe receipt), but the header still shows "Free" under their name, and "Add Scheduling" sends them back to the "Upgrade Your Plan" list.

Cause: the plan was right on the server. The browser kept the plan it saved on the day that device signed in ("Remember me" keeps a sign-in for 30 days). A payment made from another device or browser, or a plan we changed for them, never reached that saved copy.

- Fixed on 2026-11-23: every time the page loads it now re-reads the plan and extra seats from the server. A refresh of the page is enough.
- If it still shows the old plan after a refresh: sign out and sign in again (this always worked, also before the fix).
- Never tell a customer in this situation to pay again. First confirm the plan in the database (the owner's row: plan, subscription present). If the database also says Free and they have a receipt, that is a billing matter for the owner: escalate.
- On Starter, the plan and the Scheduling add-on are two separate purchases: Starter alone does not open the Schedule
  tab. Growth and Business include Scheduling (from 2026-11-26), so there is nothing extra to buy there.

## Account on hold after a failed payment (billing link)

Symptom: the owner cannot sign in, or a co-admin or manager says they see "The account owner needs to update billing".

What happens: when a subscription payment fails, the account first stays open while Stripe retries the card over the following days; the owner can sign in and change the card from the billing portal. Only when the last retry fails is the account put on hold. The owner then cannot sign in. Co-admins and managers who try to sign in see "The account owner needs to update billing". Kiosk tablets, the employee portal and the employee phone apps keep recording punches during the hold.

How the owner fixes it:
1. On the sign-in page, click "Account on hold after a failed payment?" (French: "Compte en pause après un paiement refusé?").
2. Enter their email and click "Email me a billing link" (French: "M’envoyer un lien de facturation"). The page answers the same way for any address.
3. The email goes only to the owner's address on file, and only when the account really is on hold for a failed payment.
4. The link works once and for 30 minutes. It opens Stripe's secure page for the unpaid invoice, where the owner pays with another card; that card then becomes the card for the next renewals too (the server moves it onto the subscription and any add-on or seat subscription that held the old card; if it cannot, the owner of PunchClock gets an email to follow up). If the account has been on hold past its next renewal date, the page shows the newest invoice: paying that one reopens the account. Older unpaid renewal invoices of that subscription are usually closed automatically then. Do not promise it: if one still shows as unpaid, escalate to the owner of PunchClock. If there is no open invoice, it opens Stripe's "update payment method" page.
5. Once the payment goes through, the account reopens by itself within a few minutes. The owner signs in as usual. It reopens only when nothing is left unpaid: paying an older invoice, or only the invoice of an extra seat, does not reopen an account whose plan is unpaid. In that case the owner asks for a new billing link, which shows the next invoice to pay. If they would rather cancel the unpaid seat or add-on than pay it, escalate to the owner of PunchClock.

Limits: 3 link requests an hour per address, and at most 5 billing emails a day per owner. A link that expired or was already used: ask for a new one from the sign-in page.

- Only the account owner can fix billing. A co-admin should ask the owner.
- If the owner gets no email, check spam first. Support cannot send the link for them.
- Escalate to the owner of PunchClock if a payment went through but the account is still on hold after 15 minutes.
- Help centre and FAQ entry: faq.q39 / faq.a39 (English and French).

## What managers can do (owner switches, since 2026-12-16)

Settings > **Managers and alerts** > "What managers can do" (owner and co-admins only), four switches, all on by
default: **Managers can use Clock In/Out**, **Managers can add punches**, **Managers can edit or delete punches**, and since
2026-12-23 **Managers can add or deactivate employees**.

- Clock In/Out off: managers do not see the Clock In/Out page on the website, nor kiosk mode in the Admin app.
  Tablets set up with the kiosk link or the app's kiosk mode keep working; employees clock in as usual.
- Add punches off: no + Add Punch (website), no Add punch or "clock in/out now" (app), and no approving missed punch
  requests (approving adds a punch). Managers can still deny a request.
- Edit off: managers see the punches at their sites but cannot change, move or delete one.
- Add or deactivate employees off: no + Add Employee and no Deactivate or Activate for managers. They still see and edit the
  employees at their own sites (name, PIN, email, phone access). Deleting an employee is never open to managers.
  Path to give: Settings > Managers and alerts > What managers can do, switch it off, **Save changes**.
- A manager says "The account owner has turned off adding and deactivating employees for managers": normal, the switch is
  off. The owner or a co-admin makes the change, or turns the switch back on. An Admin app that is not up to date may still
  show Add employee or Deactivate to a manager; the server refuses it all the same. Not a bug.
- "Can managers be stopped from turning a device into a kiosk?": yes, that is the **Clock In/Out** switch. For the site's
  kiosk link, also turn on "Only approved tablets can clock people in" (Sites, Kiosk Shortcut).
- The server refuses a switched-off action, so an old page or an old app version only shows an error. Owners and
  co-admins are never limited. Managers cannot change these switches.
- "Can I stop my managers from clocking people in / adding punches?": yes, send them that path. Before 2026-12-16
  the answer was no (first asked by a Business customer that day).

## One employee at two sites or more ("Also works at", since 2026-12-23)

"Can the same employee punch at both our locations?": **yes**, one employee, one PIN, one timesheet. **Growth plan and
above** (owner's decision, 2026-12-22), and the first 14 days of every new account, which allow 2 sites for that reason.
On Starter the owner sees "Also works at" locked, with the plan it needs. Someone who buys Starter during the first 14 days
keeps it until those days end.

- Exceptions: a few accounts have it from Starter because it was promised to them in writing. Before telling a Starter
  customer that it needs Growth, read what we already wrote to them; if we promised it on Starter, do not correct them, pass it to
  the owner. (Technical: `select grant_multi_site('their@address')` in the database, before or after they sign up.)

- Set up (owner or co-admin, on the website): **Employees**, Edit, keep the main site under **Site**, tick the other under
  **Also works at**, Save. The box shows only when the company has two sites or more.
- Tablets: the tablet of each ticked site lists the person at its next refresh (reload it to see it now). Same PIN. In at one
  shop and out at the other is fine: the shift counts once, and each punch keeps the site where it was made.
- Phones: with **Remote Clock-In** on for the person, **Phone clock-in allowed at** lists their sites; untick a site to
  make it tablet only. In the browser portal they choose the site in the clock-in bar. The phone app offers the allowed
  sites as well, with no update. When a site has a location and the phone is inside its boundary, that site is used.
  A shift started at a Strict site cannot be ended from outside by picking a site without a location.
- Phone steps for the owner: Settings > Clocking > Allow Remote Clock-In, then Employees > Edit: turn on **Email their hours each
  pay period**, type the email and Save. Open the person again (Send invitation shows once the email is saved): Send
  invitation, turn on Remote clock-in, tick the sites, Save.
- Hours: added together under the main site in Reports, exports and payroll emails (overtime too). One shop only: Activity,
  By shift, Site filter (a shift that starts at one shop and ends at the other shows both, and is filtered under where it started).
- Managers: the second site's manager sees the person, their punches and shifts, but only the main site's manager, the owner
  and co-admins edit the person. In the Admin phone app that manager sees the punches but not the person in the Team list.
- Plan count: one employee. Trial limits stay 10 active employees and 2 sites; a team larger than 10 can try it with some
  of its people or start on Growth (60 employees, 6 sites).
- When the 14 days end or the account goes below Growth: nothing is deleted, but the extra sites stop counting (the person is listed
  at the main site only) until the account is on Growth or above.
- Deleting a site: people who also work elsewhere are kept and moved to their other site; only that site's punches go.
- Before this, people were entered twice. To merge: tick the second site on the record they keep, then **deactivate** the
  other one (deleting it would delete its hours).
- "Not listed on the second tablet": check the tick, that the person is active, the plan, then reload the tablet.

## Reviews and testimonials (since 2026-12-19)

Owners and co-admins: menu under their name > **Leave a review** (also a dashboard card, at most every 120 days, from
21 days of use, never once they wrote one). Star rating and comments, private by default.

- Sharing is a separate box, never ticked for them. Its words are the consent (EN and FR, version v1) and the server
  stores those exact words, the date, the language and the first name and company shown, each time it is given or
  withdrawn. Only the first name and the company name they typed are ever shown, never a last name or email.
- Nothing is public until the super admin presses **Publish** in Accounts > Reviews and testimonials. Publishing is
  refused without consent in force. Editing a review takes it off the site until it is published again.
- "Take my review down" / "stop using my name": they can do it themselves (Leave a review > **Withdraw my consent**,
  or **Delete my review**). It leaves the website at once. Material already posted elsewhere (social videos) is
  removed by hand and never reused: tell the owner which review it was.
- Someone suspended or made a manager since can still withdraw or delete their own review, and a suspended account's
  review leaves the website by itself. If a customer asks you to take one down, press Unpublish or Delete in Accounts.
- Managers, the super admin and the demo cannot write one. Employees are asked only for an app-store rating, inside
  the apps.
- Marketing: Accounts > Reviews and testimonials > **Export consented (CSV)** lists only reviews whose consent is in
  force today. Check the list again before each new campaign or video; never reuse an old export.

## Co-admin invitation says "you don't have permission" (Business customer, 2026-12-16)

Symptom: the account owner (or a co-admin) opens Admins, "+ Invite Admin or Manager", keeps **Co-Admin**, types an
email and presses **Send invitation**: the error appears at once. Signing out and in does not help. Inviting a
**Manager** works.

Cause: a website bug, not the customer's role, session or plan. From 2026-11-01 to the fix, the invite window sent the
role as `co_admin`; secure-db accepts only `admin` or `manager` and refused it (403 "Forbidden: invalid role"), which
the page shows as its generic "no permission" message. Every co-admin invitation from the website failed in that
period (the last one that worked was on 2026-10-28). Manager invitations were never affected.

- Fixed in the website on 2026-12-16 (the invite window now sends `admin`). After the fix is live, a refresh of the
  page is enough; nothing to change on the customer's account. The phone apps do not send invitations.
- How to confirm it was this bug: `audit_log` rows with `event = 'role_write_blocked'`, `table_name = 'invitations'`,
  `method = 'POST'` and the customer's `admin_id`. Also check the owner's `admins` row: `parent_admin_id` empty means
  owner; `plan` gives the seat count.
- Before the fix was live, this worked as a way round: invite the person as a **Manager** (any site), and once they
  have accepted, **Edit** them on the Admins page and set the role to **Full Admin**.
- Do not tell such a customer to check their role, sign out and in, or upgrade: the owner was refused whatever the plan.
  Admins per plan, owner included: Free 1 (owner only), Starter 2, Growth 4, Business 6; managers and co-admins
  both count; extra admins are $4.90 a month each. As of 2026-12-16 the invite window does not check this limit
  (only approving a join request does, with "Co-admin limit reached for your plan"), so a limit never causes
  "no permission". If a customer has more admins than the plan includes, flag it to the owner; do not raise it with them.
- A Business customer is our largest plan: answer the same day, and escalate anything that blocks their setup.

## Referral program, December 2026 ("Refer a business")

- **Dates.** The offer ran from 1 to 31 December 2026 and **ends on 31 December 2026 at 11:59 p.m. (Toronto time)**.
  From 1 January 2027 do not bring it up. If someone asks, say it has ended and do not promise that it will return. The
  rules below stay here for codes entered before the end; the conditions are in the Terms (section 4.1).
- **The offer.** A new account created from 1 to 31 December 2026 (Toronto time) that enters another account's
  referral code gets 10% off its first paid month (Starter, Growth or Business; not add-ons; not combinable with
  another promo code). The referrer gets a $19.49 credit per referred account (the price of a month of Starter,
  whatever their own plan): $9.75 when the referred account pays its first month, $9.74 when it pays its second.
  At most 10 referred accounts earn a referrer credit ($194.90); an 11th referred account still gets its 10%.
- **Where.** Profile menu, **Refer a business**: the code, Copy code, Copy sign-up link, the counts and the credit.
  Owners and co-admins see it; managers do not. New accounts type the code in the optional "Referral code" field of
  the sign-up form, or later in the same panel ("Did another business refer you?") until their first payment.
- **How the referrer is paid.** A credit on their account, taken off their next invoice automatically. Nothing to
  claim, no payout, no cash value. A referrer on Free keeps the credit until they move to a paid plan, for at most
  12 months from when it was earned; the panel shows it as "Credit waiting for your upgrade" with the expiry date.
  Credits already applied to the account never expire.
- **Emails.** The referrer gets an email (English then French) each time a half is earned: "added to your account",
  or for a Free referrer "kept for you until <date>". The email never names the business they referred. The owner
  gets his own copy of every credit.
- **"I referred someone and got nothing."** Check in this order: did the new account type the code (the panel of the
  NEW account says "You joined with a referral code")? Has it paid yet (a Free account or one still in its 14-day
  preview has paid nothing)? Was it created between 1 and 31 December? Only half arrives after the first month; the
  other half comes after the second.
- **"My code was refused."** Reasons the screen gives: not a valid code; your own code; a code from someone in your
  own organisation (same email domain); the account already has a code; the account has already paid; the account
  was created outside December 2026; only the owner can add it. None of these can be overridden.
- **Does not count:** the same payment card on both accounts, a $0 invoice, an add-on bought alone, a first payment
  more than 90 days after sign-up, a second payment more than 75 days after the first. If the referred account
  cancels before paying a second month, the second half is never earned.
- **Never** promise a credit, add one by hand, extend the dates, or apply the discount after a payment: escalate to
  the owner with both account emails. The no-refund rule is unchanged: a referral credit is not a refund.
- **From 1 January 2027** the sign-up field, the banners and the **Refer a business** menu entry are gone. Referrals
  recorded before the end keep their 10% and keep earning, and the referrer still gets an email for each credit. If a
  customer says they were given a code but did not enter it in time, escalate to the owner; promise nothing.

## Features and how to explain them

Fixed paid time per shift (Growth and up, since 2026-12; asked for by a delivery customer). Each completed shift of
one employee counts a set time, for example 1:00 per delivery run, whatever its real length.
- Setup: Admin, Employees, edit the employee, "Fixed paid time per shift": paid minutes (5 to 720) and a start date.
  Owner and co-admins only; managers see it read-only and the server refuses their change ("managers cannot
  change pay rules"). Starter and Free see it locked; an account that drops below Growth keeps the stored rule,
  can switch it off, but cannot set or change it.
- What counts: a shift is clock-in to clock-out (a break or a label switch inside it does not split it). A
  completed shift starting on or after the start date counts exactly the fixed time: no rounding, no paid break,
  and a break during the run is ignored. A shift still open counts 0 until its clock-out is recorded or added as
  a missed punch ("On a run" in Activity and Reports).
- Where it shows: Activity shows "Fixed · real h:mm"; Reports show a FIXED badge with the real time, Excel and CSV
  add a Real Hrs column, PDF adds "[Fixed, real h:mm]"; the employee portal and the end-of-period emails use the
  paid time. Overtime (daily and weekly) counts the PAID time. Evening hours: the evening part of the real run,
  capped at the paid time.
- Changing or switching it off recalculates every shift of that employee since the start date (a warning shows
  before saving). Nothing in the punches is changed.
- Québec: the labour standards count overtime and minimum wage on time actually worked. Paying a fixed time is
  the employer's decision; the real times are kept so they can check. Do not give legal advice beyond that.
- Not in v1: a different time per work label, or per site. Log any such request.

Work labels (part of Scheduling: included in Growth and Business, the $14.95/month add-on on Starter). Customers define their own labels (a task,
a job, a project, a client) with a colour.
- Setup: Schedule, Create/Manage labels. Owners and admins only; managers can use labels, not edit them.
- Scheduling: pick a Label on each shift. A day with two kinds of work is two shifts. Use "Also apply
  this shift to" (other days) and "Also assign this shift to" (other employees).
- At clock-in (optional): Sites, edit company, "Work labels at clock-in": Off (default), Ask but allow
  skipping, or Required. The employee picks the task after their PIN; today's scheduled label is
  highlighted. "Switch task" (name, PIN, new task) records an OUT then an IN at the same moment, so
  totals and overtime are unaffected. Returning from a break keeps the same task.
- Reporting: Activity shows a label badge and filter; Edit/Add Punch can set a label. Reports has a
  Label filter, a Label column and an "Hours by label" table (also in PDF/Excel/CSV). Hours are
  attributed from the IN punch. Filtering never changes overtime. Not shown: dollar labour cost
  (planned, not built).
- Employee portal (phone clock-in, since 2026-10-31): with the same "Work labels at clock-in" setting, an
  employee who taps Clock In sees "What are you working on?" with the company's active labels (Skip only
  when the setting is "Ask but allow skipping"; Cancel records nothing). The label is saved on the IN only; a
  clock-out never asks. It needs Scheduling (Growth and up, or the add-on or its trial on Starter), like the kiosk. If it lapses the
  picker disappears and punches carry no label. If the list does not appear: check the setting, that the
  company has active labels, and the plan or add-on. Server messages: "That job is no longer available" (label
  deleted or deactivated since the page loaded) and "Please choose what you are working on" (Required).
  Requested by a consulting customer whose technicians move between client jobs.
- A label is not the employee's Department. Department says who a person is; a label says what a
  shift or stretch of work is for.
- The Scheduling trial is 14 days and self-serve (from 2026-10-28): Schedule tab, "Try it free for 14 days"
  (owner only, once per account, no card; Free and Starter. Growth and up include Scheduling and are not offered
  the trial, so it stays unused should they move down to Starter). It is only an end date on the owner's account
  (`admins.scheduling_trial_ends_at`, set by secure-db `start_scheduling_trial`); `scheduling_addon` stays true only
  for a paying account, so nothing has to be switched off and trials never count as revenue. While it runs the
  Schedule tab, work labels (admin and kiosk) and the employee portal's team schedule are open; a banner shows the
  days left and a "Keep it" button. After it, the Schedule tab shows the sample week and says the trial ended.
  To give someone a second trial by hand, set the end date back to null (or in the future) on their owner row.

Evening hours (added 2026-10-22, all plans). For customers who pay an evening/night premium.
- Setup: Settings, Pay and hours tab, "Evening Hours": tick "Report evening hours separately", then From
  (default 17:00), Until (empty = end of day) and the weekdays. The window cannot cross midnight (a shift
  running past midnight counts the part before midnight; the part after is judged against the next day).
- Result: Reports on screen, Excel, CSV and PDF get an "Evening Hrs" column (per punch, per employee
  total, per site total) and a stat card. Regular and overtime hours do NOT change, and punch rounding is
  applied the same way as the hour totals. Not in the employee portal or the emailed period summaries.
- It does not price the premium: we store no wages, so customers apply their own rate to the hours.

Calendar sync, "Add my shifts to my calendar" (added 2026-11-14; needs Scheduling, which is included in Growth and
Business or the add-on or its trial on Starter, plus the employee portal). In the employee portal, My Schedule, the employee presses "Get my calendar link" and
adds it once to Google Calendar, Apple Calendar or Outlook. Their own shifts then show there: time, work label,
site name and the note. Nothing else is in the calendar, and nobody else's shifts.
- It is a private link per employee, read-only. It is shown once, when it is made. To add it to a second
  calendar the employee presses "Get a new link"; the old one stops working at once, so the first calendar
  needs the new link too. Up to 5 new links an hour.
- **"I changed a shift and the calendar still shows the old one."** Normal. Calendar apps re-read a link on their
  own timetable and we cannot hurry them: Google Calendar about once or twice a day, Apple and Outlook usually
  within a few hours. The portal and the emailed schedule are always current. Do not promise same-day updates.
- **"Add to Google Calendar" does nothing on a phone.** Google only adds a calendar by link on a computer
  (calendar.google.com, Other calendars, +, From URL). Once added there it shows in the phone app (if not, in
  the app: Settings, the calendar's name, turn Sync on).
- **The calendar stopped updating or went empty.** Check, in this order: the employee pressed "Get a new link" or
  "Turn off"; an admin cancelled it (employee dialog, "Calendar link: on ... Cancel link") or revoked portal
  access; the employee was made inactive; the Scheduling add-on or trial ended (Starter), or the account went back to
  Free. In the last case the same link works again when the plan is back; in the others the employee makes a
  new link.
- An owner, co-admin or the site's manager can see that a link exists and when a calendar last read it, and can
  cancel it. Nobody but the employee can see or create the link. If a link was shared by mistake: cancel it or
  have the employee get a new one.
- Not included: a company-wide calendar, co-workers' shifts, time off or holidays in the calendar, instant
  updates, and changing a shift from the calendar. Log requests for those in the deferred list.
- Gemini / Google Workspace AI: asked on 2026-11-13. Google does not let a Workspace account add its own
  connector today, so the answer is "not yet"; the Claude and ChatGPT connector is the one in progress.

Quebec statutory holidays (added 2026-10-22, part of Scheduling). Schedule, Holidays, "Add Quebec
statutory holidays": adds the 8 statutory holidays for the chosen year for all sites, skipping dates that
are already listed. Good Friday is used for the Easter holiday (employer may use Easter Monday: delete it
and add that date); Canada Day moves to 2 July when 1 July is a Sunday. Holidays are only a calendar flag
in the schedule. We do NOT calculate holiday pay (no wages stored).

Not available yet (say so plainly; see the deferred-requests memory): authorized-devices-only punching
(the terminal "revoke" button only hides a device), multi-factor sign-in for admins, offline punching on the
kiosk, payroll integrations such as ADP (exports only), leave balances, wages and premium amounts.

Other recent changes
- Homepage on a phone or a half-width window (since 2026-11-17): the section links, Employee Portal, **Admin Login**, the
  light/dark switch and Get Started Free are inside the menu button (three lines) at the top right of the header, below
  about 1,240 px. Customers who say "the login disappeared" just need to open that menu.
- Reports and Activity: Previous / Next / Current period buttons that step through pay periods.
- Schedule: "Clear week" for one employee; copy a shift to other employees; a company setting lets
  site managers see and schedule staff from all sites (off means only their own sites).
- Retention: records older than 18 months are archived monthly. Every company can always pull reports
  for the last 18 months. Older data is available on request. This is stated in the Terms
  and the Privacy Policy.
- Kiosk device list (site settings) shows IP, model and OS, which helps identify a tablet.
- Kiosks reload themselves when they detect stale data (fixes a past ghost clock-in issue).
- "How did you hear about us?" (sign-up form, optional, since 2026-11-07): together with the
  campaign tags of the link a visitor arrived with and the domain of the site that sent them, it is
  stored once on the new account (columns `admins.signup_*`) so we can see which channel brings
  customers. It is optional, has no effect on the account, cannot be edited afterwards, and is listed
  in the Privacy Policy (section 1). If someone asks: "It only tells us how you found us, so we know
  where to spend our time; you can leave it blank."

## Diagnostic recipes

- "Someone shows clocked in who wasn't there": check the kiosk's site and device list, and whether the
  punch came from MOBILE (location map in Activity). A stale kiosk screen was a past cause.
- "Report or Activity missing punches": the data layer pages through results and reports split large
  ranges; very large ranges ask the user to narrow the dates.
- "Hours look wrong": compare punched_at, punch_date and punch_time, then look for is_manual,
  synced_late, break rows (is_break) and task switches (is_switch pairs with no gap).

- "Company settings / company information will not save, nothing happens when I press Save": from
  2026-10-13 to 2026-10-20 the company edit form threw an error on every account WITHOUT the Scheduling
  add-on (a variable used before it was declared in saveCompany), so nothing reached the server and no
  error showed. Fixed 2026-10-20. If it is reported again, first check audit_log for a `companies` PATCH
  by that admin (none = the click never reached the server, so it is a browser-side error), ask for a
  hard reload (Ctrl+Shift+R, or fully close and reopen the app) and a screenshot of the console.

- "An employee cannot sign in" / "Invalid credentials or account not verified": that exact wording only
  exists on the ADMIN sign-in screen (punchclock.ca, "Admin Login"). The employee portal at
  https://www.punchclock.ca/employee.html says "Invalid email or password." instead. So the employee is
  almost certainly typing their email on the wrong page: employees have a portal account, not an admin
  account, so the admin screen can never accept them, and its "Forgot password?" sends nothing (it only
  looks up admins), which looks like "the reset email never arrives". Check this FIRST (a clinic customer's
  employee, Oct 16-20, took three rounds because it was missed). Since 2026-10-20 the admin
  sign-in card, its error message and its forgot-password page link to the employee portal.
- Employee wants a new password: in the portal, tap "Change password" at the bottom of the page (or the
  circle with their initial, top right); it needs the current password. If they forgot it, "Forgot your
  password?" on the portal sign-in page emails a 6-digit code (15 minutes). If that cannot work, ask the
  owner to set a temporary password (the procedure is in the owner's private notes, not here) and tell
  the employee to change it at once. Emails are matched case-insensitively. Portal account emails are
  stored in lowercase.

- "Nothing works: punches, login and reports all fail for everyone" with HTTP 402 "service restricted":
  that is the database provider's plan quota, not a bug. It happened once, on 2026-10-22 for about two and
  a half hours (Free plan over its data and function quota); the project is now on a paid plan and the
  kiosks were made about 95% lighter. Punches attempted during an outage were never recorded: ask the
  customer who was clocked in and out during that window and add the missing punches from Activity
  (Add punch). Check the provider's Billing > Usage page before anything else.

## Style of a good reply

State what happened in plain words, say what was fixed and for whom, say what changes from now on,
and give one concrete step the customer can take themselves, using the exact on-screen names (they
are in the app's French and English dictionaries). Do not blame the employee unless it was their action.

## Season and the customer's kind of business (owner's direction, 2026-11-19)

- Keep the time of year in mind in every reply. From late November to early January customers are hiring seasonal
  staff, adding shifts, closing for the holidays and doing year-end payroll: where it fits the question, mention the
  one feature that helps with that (adding employees within the plan limit, the Québec statutory holidays button in
  Scheduling, the period summary for the accountant). In the weeks of Christmas and New Year a short seasonal wish at
  the end of a reply is welcome ("Joyeuses fêtes" / "Happy holidays"). One line, never a sales pitch.
- Do not assume a tablet at a fixed place. Ask or read how the team works. For teams on the road (technicians,
  installers, home-care nurses and aides, cleaning crews, snow removal, delivery), lead with phone clock-in: each
  person clocks in from their own phone, with the location shown on each punch (Starter and up), set up in one window
  from Employees. For a shop, a restaurant or a clinic, lead with the tablet and PINs.
- Never announce a promotion, discount, referral offer or price change unless it is written in this playbook.
