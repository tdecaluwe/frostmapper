# chk.sh TREE OUT : size_check with libaom's decoder and exact reconstruction (LIBAOM: headers, LIBAOM_SO: library)
. "$(dirname "$0")/env.sh"; clang++ -O2 -std=gnu++20 -w -fno-exceptions -fno-rtti -DTINY_RECON -DTINY_THREE_PRICE -I "$1/tiny/src" ${LIBAOM:+-I "$LIBAOM"} -x c++ "$1/tiny/src/av1.c" "$1/tiny/src/tavif.c" "$1/bench/size_check.cpp" -x none ${LIBAOM_SO:--laom} -lm -lpthread -o "$2"
