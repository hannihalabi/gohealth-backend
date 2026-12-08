-- Läkarutlåtande joins the certificate forms.
alter table clinical_private.certificates drop constraint certificates_template_check;
alter table clinical_private.certificates add constraint certificates_template_check
  check (template in ('sjukintyg', 'utlatande', 'friskintyg', 'narvaro', 'reseintyg', 'fritt'));
