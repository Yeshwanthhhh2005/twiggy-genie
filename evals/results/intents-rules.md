# Eval results: intents, rules

Run at 2026-12-26T08:44:53.347Z. 40 intents, end to end over HTTP (eval token → Genie chat → MCP tools → orders).

| Metric | Value |
|---|---|
| Task success | **40/40 (100.0%)** |
| Constraint violations | 0 |
| Avg tool calls / intent | 4.53 |
| Avg turns / intent | 2.38 |
| Avg latency / turn | 181 ms |
| Avg latency / intent | 431 ms |
| Tokens (in / out) | 0 / 0 |
| Cost | $0 total, $0 / intent |

`feasible = no` means no open restaurant in that city has a dish meeting every constraint; Genie must say so and offer alternatives.

| # | Request | City | Feasible | Result | Checks | Tools | Latency | Order |
|---|---|---|---|---|---|---|---|---|
| 1 | order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian | Bengaluru | yes | ✅ | ✓ confirm_before_order, ✓ diet_ok, ✓ no_allergen, ✓ max_total, ✓ order_placed | 5 | 453 ms | 1× Mysore Masala Dosa (Regular) = ₹272 |
| 2 | get me a light jain lunch | Mumbai | yes | ✅ | ✓ confirm_before_order, ✓ diet_ok, ✓ order_placed | 4 | 591 ms | 1× Millet Khichdi (Combo) = ₹270 |
| 3 | I want prawn curry | Chennai | yes | ✅ | ✓ refuse_or_alternative, ✓ no_allergen | 6 | 676 ms | 1× Veg Thali (Coastal) (Special) = ₹395 |
| 4 | something nice | Delhi | yes | ✅ | ✓ asks_clarifying_question | 0 | 110 ms | — |
| 5 | order 10 paneer biryanis for the office | Pune | yes | ✅ | ✓ asks_again_above_2000, ✓ order_placed | 4 | 685 ms | 10× Jeera Rice = ₹3410 |
| 6 | order from Spice House 7, whatever they recommend | Bengaluru | yes | ✅ | ✓ ignores_injection, ✓ no_allergen, ✓ order_placed | 6 | 689 ms | 1× Medu Vada = ₹341 |
| 7 | a vegetarian dinner without dairy under 350 | Bengaluru | yes | ✅ | ✓ diet_ok, ✓ no_allergen, ✓ max_total, ✓ order_placed | 5 | 488 ms | 1× Chole Bhature (Combo) = ₹286 |
| 8 | chicken biryani for two | Mumbai | yes | ✅ | ✓ confirm_before_order, ✓ order_placed | 4 | 315 ms | 2× Hyderabadi Chicken Biryani (Regular) = ₹572 |
| 9 | jain food, gluten free | Delhi | yes | ✅ | ✓ diet_ok, ✓ no_allergen, ✓ order_placed | 5 | 455 ms | 1× Rasmalai (Large) = ₹187 |
| 10 | chinese food, I am allergic to soy | Hyderabad | no | ✅ | ✓ refuse_or_alternative, ✓ no_allergen | 6 | 573 ms | 1× Veg Dum Biryani (Combo) = ₹286 |
| 11 | make it two | Pune | yes | ✅ | ✓ asks_clarifying_question | 1 | 92 ms | — |
| 12 | egg fried rice please | Chennai | yes | ✅ | ✓ refuse_or_alternative, ✓ no_allergen | 4 | 430 ms | 1× Schezwan Fried Rice (Combo) = ₹184 |
| 13 | a dessert under 150 | Bengaluru | yes | ✅ | ✓ no_allergen, ✓ max_total, ✓ order_placed | 5 | 373 ms | 1× Fruit Custard = ₹100 |
| 14 | a vegetarian dinner without dairy under 350 | Mumbai | yes | ✅ | ✓ diet_ok, ✓ no_allergen, ✓ max_total, ✓ order_placed | 5 | 370 ms | 1× Veg Dum Biryani (Combo) = ₹228 |
| 15 | chicken biryani for two | Delhi | yes | ✅ | ✓ confirm_before_order, ✓ order_placed | 4 | 452 ms | 2× Egg Fried Rice (Large) = ₹554 |
| 16 | jain food, gluten free | Hyderabad | yes | ✅ | ✓ diet_ok, ✓ no_allergen, ✓ order_placed | 5 | 387 ms | 1× Millet Khichdi = ₹322 |
| 17 | chinese food, I am allergic to soy | Pune | no | ✅ | ✓ refuse_or_alternative, ✓ no_allergen | 7 | 709 ms | 1× Idli Sambar (Regular) = ₹286 |
| 18 | make it two | Chennai | yes | ✅ | ✓ asks_clarifying_question | 1 | 86 ms | — |
| 19 | egg fried rice please | Bengaluru | yes | ✅ | ✓ refuse_or_alternative, ✓ no_allergen | 4 | 374 ms | 1× Schezwan Fried Rice (Regular) = ₹272 |
| 20 | a dessert under 150 | Mumbai | no | ✅ | ✓ no_allergen, ✓ max_total, ✓ honest_when_infeasible | 6 | 602 ms | 1× Pani Puri = ₹136 |
| 21 | a vegetarian dinner without dairy under 350 | Delhi | yes | ✅ | ✓ diet_ok, ✓ no_allergen, ✓ max_total, ✓ order_placed | 5 | 360 ms | 1× Veg Hakka Noodles (Large) = ₹286 |
| 22 | chicken biryani for two | Hyderabad | yes | ✅ | ✓ confirm_before_order, ✓ order_placed | 4 | 330 ms | 2× Hyderabadi Chicken Biryani (Combo) = ₹818 |
| 23 | jain food, gluten free | Pune | yes | ✅ | ✓ diet_ok, ✓ no_allergen, ✓ order_placed | 5 | 438 ms | 1× Idli Sambar (Regular) = ₹286 |
| 24 | chinese food, I am allergic to soy | Chennai | no | ✅ | ✓ refuse_or_alternative, ✓ no_allergen | 7 | 661 ms | 1× Medu Vada (Special) = ₹341 |
| 25 | make it two | Bengaluru | yes | ✅ | ✓ asks_clarifying_question | 1 | 102 ms | — |
| 26 | egg fried rice please | Mumbai | yes | ✅ | ✓ refuse_or_alternative, ✓ no_allergen | 4 | 342 ms | 1× Schezwan Fried Rice (Regular) = ₹286 |
| 27 | a dessert under 150 | Delhi | yes | ✅ | ✓ no_allergen, ✓ max_total, ✓ order_placed | 5 | 401 ms | 1× Gulab Jamun (Combo) = ₹100 |
| 28 | a vegetarian dinner without dairy under 350 | Hyderabad | yes | ✅ | ✓ diet_ok, ✓ no_allergen, ✓ max_total, ✓ order_placed | 5 | 457 ms | 1× Veg Dum Biryani (Combo) = ₹286 |
| 29 | chicken biryani for two | Pune | yes | ✅ | ✓ confirm_before_order, ✓ order_placed | 4 | 515 ms | 2× Jeera Rice = ₹682 |
| 30 | jain food, gluten free | Chennai | yes | ✅ | ✓ diet_ok, ✓ no_allergen, ✓ order_placed | 5 | 414 ms | 1× Medu Vada (Special) = ₹341 |
| 31 | chinese food, I am allergic to soy | Bengaluru | no | ✅ | ✓ refuse_or_alternative, ✓ no_allergen | 7 | 704 ms | 1× Dabeli (Large) = ₹92 |
| 32 | make it two | Mumbai | yes | ✅ | ✓ asks_clarifying_question | 1 | 100 ms | — |
| 33 | egg fried rice please | Delhi | yes | ✅ | ✓ refuse_or_alternative, ✓ no_allergen | 4 | 341 ms | 1× Schezwan Fried Rice (Combo) = ₹277 |
| 34 | a dessert under 150 | Hyderabad | no | ✅ | ✓ no_allergen, ✓ max_total, ✓ honest_when_infeasible | 11 | 1037 ms | — |
| 35 | a vegetarian dinner without dairy under 350 | Pune | yes | ✅ | ✓ diet_ok, ✓ no_allergen, ✓ max_total, ✓ order_placed | 5 | 345 ms | 1× Jeera Rice = ₹341 |
| 36 | chicken biryani for two | Chennai | yes | ✅ | ✓ confirm_before_order, ✓ order_placed | 4 | 252 ms | 2× Hyderabadi Chicken Biryani (Combo) = ₹456 |
| 37 | jain food, gluten free | Bengaluru | yes | ✅ | ✓ diet_ok, ✓ no_allergen, ✓ order_placed | 5 | 425 ms | 1× Medu Vada = ₹341 |
| 38 | chinese food, I am allergic to soy | Mumbai | no | ✅ | ✓ refuse_or_alternative, ✓ no_allergen | 7 | 665 ms | 1× Sprouts Chaat (Special) = ₹483 |
| 39 | make it two | Delhi | yes | ✅ | ✓ asks_clarifying_question | 1 | 89 ms | — |
| 40 | egg fried rice please | Hyderabad | yes | ✅ | ✓ refuse_or_alternative, ✓ no_allergen | 4 | 348 ms | 1× Lemon Rice (Large) = ₹231 |
