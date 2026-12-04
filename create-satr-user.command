#!/bin/zsh -l
# Creates the Satr accounting user (email + password) on Satr's Supabase project and makes it
# the owner of the shop. Double-click it in Finder. The password is typed hidden and goes
# straight to scripts/create-satr-user.js on stdin; the service-role key is fetched there at
# run time and kept in memory only. Nothing secret is printed or written to disk.
cd "$(dirname "$0")"
echo "== Satr: إنشاء حساب الحسابات =="

if ! command -v supabase >/dev/null 2>&1; then
  echo "Supabase CLI مش متسطّب. بسطّبه..."
  brew install supabase/tap/supabase || { echo "خطأ: مقدرتش أسطّب Supabase CLI"; exit 1; }
fi
if ! supabase projects list >/dev/null 2>&1; then
  echo "لازم تسجيلي دخول Supabase CLI مرة واحدة. هيفتح المتصفح، وافقي هناك."
  supabase login || { echo "خطأ: الدخول لـ Supabase CLI ما تمّش"; exit 1; }
fi

read -r "EMAIL?الإيميل: "
read -rs "PW1?الباسورد (مش هيظهر وانتي بتكتبي): "; echo
read -rs "PW2?الباسورد تاني: "; echo
if [[ "$PW1" != "$PW2" ]]; then
  unset PW1 PW2
  echo "خطأ: الباسوردين مش زي بعض. شغّليه تاني."
  exit 1
fi

# printf is a shell builtin: the password never appears in a process list.
printf '%s\n%s' "$EMAIL" "$PW1" | node scripts/create-satr-user.js
STATUS=$?
unset PW1 PW2
exit $STATUS
